#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("run") {
        if let Err(error) = ttt::run_cli(&args) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    ttt::run();
}
