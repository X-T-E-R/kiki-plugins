use {{RUST_CRATE}}::format_health_banner;

fn main() {
    match format_health_banner("{{RUST_CRATE}}") {
        Ok(banner) => println!("{banner}"),
        Err(err) => {
            eprintln!("error: {err}");
            std::process::exit(1);
        }
    }
}
