// Release: без консольного окна на Windows
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // режим ProxyCommand для ssh.exe: NETRUNNER.exe --nr-proxy <host> <port>
    let a: Vec<String> = std::env::args().collect();
    if a.len() >= 4 && a[1] == "--nr-proxy" { std::process::exit(netrunner_lib::proxy_main(&a[2], &a[3])); }
    netrunner_lib::run()
}
