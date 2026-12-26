// Прокси для SSH (порт proxy.js). Два режима:
//   1) модуль: parse() / connect_via() — для «Проверить», SFTP, проверки приватности;
//   2) ProxyCommand для ssh.exe:  NETRUNNER.exe --nr-proxy %h %p  (сам прокси — из env NR_PROXY,
//      чтобы логин/пароль не светились в командной строке и списке процессов).
use anyhow::{anyhow, bail, Result};
use base64::Engine;
use percent_encoding::percent_decode_str;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;

#[derive(Clone, Debug)]
pub struct Proxy { pub kind: String, pub host: String, pub port: u16, pub user: String, pub pass: String }

fn kind_of(s: &str) -> Option<&'static str> {
    Some(match s { "auto" => "auto", "socks" | "socks5" | "socks5h" => "socks5", "socks4" | "socks4a" => "socks4", "http" => "http", "https" => "https", _ => return None })
}
fn split_host_port(hp: &str) -> Result<(String, String)> {
    if let Some(c) = regex::Regex::new(r"^\[(.+)\]:(\d{1,5})$").unwrap().captures(hp) { return Ok((c[1].into(), c[2].into())); }
    let i = hp.rfind(':').ok_or_else(|| anyhow!("нет порта в «{}»", hp))?;
    Ok((hp[..i].into(), hp[i + 1..].into()))
}
fn is_host_port(x: &str) -> bool {
    regex::Regex::new(r"^[^:@\s]+:\d{1,5}$").unwrap().is_match(x) || regex::Regex::new(r"(?i)^\[[0-9a-f:.]+\]:\d{1,5}$").unwrap().is_match(x)
}
fn dec(x: &str) -> String { percent_decode_str(x).decode_utf8().map(|c| c.into_owned()).unwrap_or_else(|_| x.to_string()) }
fn is_port(x: &str) -> bool { regex::Regex::new(r"^\d{1,5}$").unwrap().is_match(x) }

pub fn parse(raw: &str) -> Result<Option<Proxy>> {
    let mut s = raw.trim().to_string();
    if s.is_empty() { return Ok(None); }
    let mut kind = "auto".to_string();
    if let Some(c) = regex::Regex::new(r"(?i)^([a-z0-9]+)://").unwrap().captures(&s.clone()) {
        kind = kind_of(&c[1].to_lowercase()).ok_or_else(|| anyhow!("неизвестный тип прокси «{}» (есть socks5, socks4, http)", &c[1]))?.into();
        s = s[c[0].len()..].to_string();
    }
    while s.ends_with('/') { s.pop(); }
    if !s.contains("://") && s.chars().any(char::is_whitespace) { s = s.split_whitespace().collect::<Vec<_>>().join(":"); }
    let (mut user, mut pass) = (String::new(), String::new());
    let (host, port);
    if let Some(at) = s.rfind('@') {
        let (a, b) = (&s[..at], &s[at + 1..]);
        let (cred, hp) = if is_host_port(b) { (a, b) } else if is_host_port(a) { (b, a) } else { bail!("не понял, где адрес прокси") };
        match cred.find(':') { Some(ci) => { user = dec(&cred[..ci]); pass = dec(&cred[ci + 1..]); } None => user = dec(cred) }
        let (h, p) = split_host_port(hp)?; host = h; port = p;
    } else if s.starts_with('[') {
        let (h, p) = split_host_port(&s)?; host = h; port = p;
    } else {
        let p: Vec<&str> = s.split(':').collect();
        if p.len() == 2 { host = p[0].into(); port = p[1].into(); }
        else if p.len() >= 4 && is_port(p[1]) { host = p[0].into(); port = p[1].into(); user = p[2].into(); pass = p[3..].join(":"); }
        else if p.len() >= 4 && is_port(p[p.len() - 1]) { host = p[p.len() - 2].into(); port = p[p.len() - 1].into(); user = p[0].into(); pass = p[1..p.len() - 2].join(":"); }
        else { bail!("не понял формат прокси") }
    }
    let port: u16 = port.parse().ok().filter(|p| *p >= 1).ok_or_else(|| anyhow!("неверный адрес/порт прокси"))?;
    if host.is_empty() { bail!("неверный адрес/порт прокси") }
    if user.len() > 255 || pass.len() > 255 { bail!("логин/пароль прокси длиннее 255") }
    Ok(Some(Proxy { kind, host, port, user, pass }))
}

// описание БЕЗ пароля — только это уходит в интерфейс
pub fn describe(p: &Proxy) -> String {
    format!("{} {}:{}{}", if p.kind == "auto" { "авто" } else { &p.kind }, p.host, p.port, if p.user.is_empty() { String::new() } else { format!(" (логин {})", p.user) })
}

// ── поток: TCP или TLS, плюс байты, которые прокси успел прислать после рукопожатия ──
pub trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}
pub type BoxIo = Box<dyn Io>;

pub struct Prefixed { pre: Vec<u8>, pos: usize, inner: BoxIo }
impl Prefixed { pub fn new(pre: Vec<u8>, inner: BoxIo) -> Self { Prefixed { pre, pos: 0, inner } } }
impl AsyncRead for Prefixed {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        if self.pos < self.pre.len() {
            let n = (self.pre.len() - self.pos).min(buf.remaining());
            let start = self.pos;
            buf.put_slice(&self.pre[start..start + n]);
            self.pos += n;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}
impl AsyncWrite for Prefixed {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, b: &[u8]) -> Poll<std::io::Result<usize>> { Pin::new(&mut self.inner).poll_write(cx, b) }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> { Pin::new(&mut self.inner).poll_flush(cx) }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> { Pin::new(&mut self.inner).poll_shutdown(cx) }
}

pub struct Conn { pub io: BoxIo, pub rest: Vec<u8>, pub detected: Option<&'static str> }
impl Conn { pub fn stream(self) -> Prefixed { Prefixed::new(self.rest, self.io) } }

pub fn tls_config() -> Arc<tokio_rustls::rustls::ClientConfig> {
    let mut roots = tokio_rustls::rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    Arc::new(tokio_rustls::rustls::ClientConfig::builder_with_provider(Arc::new(tokio_rustls::rustls::crypto::ring::default_provider()))
        .with_protocol_versions(&[&tokio_rustls::rustls::version::TLS13, &tokio_rustls::rustls::version::TLS12]).unwrap()
        .with_root_certificates(roots).with_no_client_auth())
}
pub async fn tls_wrap(io: BoxIo, host: &str) -> Result<BoxIo> {
    let name = match host.parse::<IpAddr>() {
        Ok(ip) => rustls_pki_types::ServerName::IpAddress(ip.into()),
        Err(_) => rustls_pki_types::ServerName::try_from(host.to_string()).map_err(|_| anyhow!("неверное имя для TLS"))?,
    };
    let s = tokio_rustls::TlsConnector::from(tls_config()).connect(name, io).await?;
    Ok(Box::new(s))
}

pub async fn tcp(host: &str, port: u16, timeout: Duration) -> Result<TcpStream> {
    match tokio::time::timeout(timeout, TcpStream::connect((host, port))).await {
        Err(_) => bail!("таймаут"),
        Ok(Err(e)) => Err(e.into()),
        Ok(Ok(s)) => { let _ = s.set_nodelay(true); Ok(s) }
    }
}
async fn to_proxy(p: &Proxy, timeout: Duration, secure: bool) -> Result<BoxIo> {
    let s = match tokio::time::timeout(timeout, TcpStream::connect((p.host.as_str(), p.port))).await {
        Err(_) => bail!("прокси не отвечает (таймаут)"),
        Ok(Err(e)) => bail!("нет связи с прокси: {}", e),
        Ok(Ok(s)) => s,
    };
    let _ = s.set_nodelay(true);
    if secure { return tokio::time::timeout(timeout, tls_wrap(Box::new(s), &p.host)).await.map_err(|_| anyhow!("прокси не отвечает (таймаут)"))?; }
    Ok(Box::new(s))
}

#[derive(Debug)]
struct NotSocks;
impl std::fmt::Display for NotSocks { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("не SOCKS5") } }
impl std::error::Error for NotSocks {}

const SOCKS5_ERR: [&str; 9] = ["", "общий сбой", "запрещено правилами", "сеть недоступна", "хост недоступен", "соединение отклонено", "TTL истёк", "команда не поддерживается", "тип адреса не поддерживается"];

async fn socks5(p: &Proxy, host: &str, port: u16, timeout: Duration) -> Result<Conn> {
    let mut s = to_proxy(p, timeout, false).await?;
    let fut = async {
        s.write_all(if p.user.is_empty() { &[5, 1, 0][..] } else { &[5, 2, 0, 2][..] }).await?;
        let mut g = [0u8; 2]; s.read_exact(&mut g).await?;
        if g[0] != 5 { return Err(anyhow::Error::new(NotSocks)); }
        if g[1] == 2 {
            if p.user.is_empty() { bail!("прокси требует логин/пароль") }
            let mut m = vec![1u8, p.user.len() as u8]; m.extend(p.user.as_bytes()); m.push(p.pass.len() as u8); m.extend(p.pass.as_bytes());
            s.write_all(&m).await?;
            let mut a = [0u8; 2]; s.read_exact(&mut a).await?;
            if a[1] != 0 { bail!("прокси отклонил логин/пароль") }
        } else if g[1] != 0 { bail!("прокси не принял способ входа") }
        let mut req = vec![5u8, 1, 0];
        match host.parse::<Ipv4Addr>() {
            Ok(ip) => { req.push(1); req.extend(ip.octets()); }
            Err(_) => { req.push(3); req.push(host.len() as u8); req.extend(host.as_bytes()); }
        }
        req.extend([(port >> 8) as u8, (port & 255) as u8]);
        s.write_all(&req).await?;
        let mut head = [0u8; 4]; s.read_exact(&mut head).await?;
        if head[1] != 0 { bail!("прокси: {}", SOCKS5_ERR.get(head[1] as usize).map(|x| x.to_string()).unwrap_or(format!("ошибка {}", head[1]))) }
        let len = match head[3] { 1 => 4, 4 => 16, _ => { let mut l = [0u8; 1]; s.read_exact(&mut l).await?; l[0] as usize } };
        let mut skip = vec![0u8; len + 2]; s.read_exact(&mut skip).await?;
        Ok(())
    };
    match tokio::time::timeout(timeout, fut).await {
        Err(_) => bail!("прокси не отвечает (таймаут)"),
        Ok(Err(e)) => Err(map_eof(e)),
        Ok(Ok(())) => Ok(Conn { io: s, rest: vec![], detected: None }),
    }
}
fn map_eof(e: anyhow::Error) -> anyhow::Error {
    if let Some(io) = e.downcast_ref::<std::io::Error>() { if io.kind() == std::io::ErrorKind::UnexpectedEof { return anyhow!("прокси закрыл соединение"); } }
    e
}

async fn socks4(p: &Proxy, host: &str, port: u16, timeout: Duration) -> Result<Conn> {
    let mut s = to_proxy(p, timeout, false).await?;
    let fut = async {
        let v4 = host.parse::<Ipv4Addr>().ok();
        let mut m = vec![4u8, 1, (port >> 8) as u8, (port & 255) as u8];
        m.extend(v4.map(|ip| ip.octets()).unwrap_or([0, 0, 0, 1]));
        m.extend(p.user.as_bytes()); m.push(0);
        if v4.is_none() { m.extend(host.as_bytes()); m.push(0); }
        s.write_all(&m).await?;
        let mut a = [0u8; 8]; s.read_exact(&mut a).await?;
        if a[1] != 0x5a { bail!("SOCKS4 прокси отказал (код {})", a[1]) }
        Ok(())
    };
    match tokio::time::timeout(timeout, fut).await {
        Err(_) => bail!("прокси не отвечает (таймаут)"),
        Ok(Err(e)) => Err(map_eof(e)),
        Ok(Ok(())) => Ok(Conn { io: s, rest: vec![], detected: None }),
    }
}

async fn http(p: &Proxy, host: &str, port: u16, timeout: Duration) -> Result<Conn> {
    let mut s = to_proxy(p, timeout, p.kind == "https").await?;
    let fut = async {
        let target = if host.parse::<std::net::Ipv6Addr>().is_ok() { format!("[{}]:{}", host, port) } else { format!("{}:{}", host, port) };
        let mut req = format!("CONNECT {t} HTTP/1.1\r\nHost: {t}\r\n", t = target);
        if !p.user.is_empty() { req += &format!("Proxy-Authorization: Basic {}\r\n", base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", p.user, p.pass))); }
        req += "\r\n";
        s.write_all(req.as_bytes()).await?;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let end = loop {
            let n = s.read(&mut chunk).await?;
            if n == 0 { bail!("прокси закрыл соединение") }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") { break i + 4; }
            if buf.len() > 16384 { bail!("слишком длинный ответ прокси") }
        };
        let head = String::from_utf8_lossy(&buf[..end]).to_string();
        let code: u16 = regex::Regex::new(r"^HTTP/\d\.\d\s+(\d{3})").unwrap().captures(&head).and_then(|c| c[1].parse().ok()).unwrap_or(0);
        if code == 407 { bail!("прокси требует/не принял логин-пароль (407)") }
        if code != 200 { bail!("HTTP-прокси ответил {}", if code > 0 { code.to_string() } else { head.lines().next().unwrap_or("").chars().take(60).collect() }) }
        Ok(buf[end..].to_vec())
    };
    match tokio::time::timeout(timeout, fut).await {
        Err(_) => bail!("прокси не отвечает (таймаут)"),
        Ok(Err(e)) => Err(map_eof(e)),
        Ok(Ok(rest)) => Ok(Conn { io: s, rest, detected: None }),
    }
}

pub async fn connect_via(p: &Proxy, host: &str, port: u16, timeout: Duration) -> Result<Conn> {
    match p.kind.as_str() {
        "socks5" => socks5(p, host, port, timeout).await,
        "socks4" => socks4(p, host, port, timeout).await,
        "http" | "https" => http(p, host, port, timeout).await,
        _ => match socks5(p, host, port, timeout).await {
            Ok(mut c) => { c.detected = Some("socks5"); Ok(c) }
            Err(e) if e.downcast_ref::<NotSocks>().is_some() => { let mut c = http(p, host, port, timeout).await?; c.detected = Some("http"); Ok(c) }
            Err(e) => Err(e),
        },
    }
}

/// режим ProxyCommand: stdin/stdout ssh.exe ↔ прокси
pub fn proxy_main(host: &str, port: &str) -> i32 {
    let raw = std::env::var("NR_PROXY").unwrap_or_default();
    std::env::remove_var("NR_PROXY");
    let p = match parse(&raw) { Ok(Some(p)) => p, Ok(None) => { eprintln!("[proxy] прокси не задан"); return 1; } Err(e) => { eprintln!("[proxy] {}", e); return 1; } };
    let port: u16 = match port.parse() { Ok(v) => v, Err(_) => { eprintln!("[proxy] неверный порт"); return 1; } };
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async move {
        let c = match connect_via(&p, host, port, Duration::from_secs(20)).await { Ok(c) => c, Err(e) => { eprintln!("[proxy] {}", e); return 1; } };
        let (mut rd, mut wr) = tokio::io::split(c.stream());
        let mut stdin = tokio::io::stdin();
        let mut stdout = tokio::io::stdout();
        let up = async { let _ = tokio::io::copy(&mut stdin, &mut wr).await; let _ = wr.shutdown().await; };
        let down = async { let _ = tokio::io::copy(&mut rd, &mut stdout).await; let _ = stdout.flush().await; };
        tokio::select! { _ = down => {}, _ = async { up.await; std::future::pending::<()>().await } => {} }
        0
    })
}
