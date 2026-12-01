//! Core domain library for `{{RUST_CRATE}}`.

/// Validates a service name and formats a concise health banner.
pub fn format_health_banner(service: &str) -> Result<String, &'static str> {
    let trimmed = service.trim();
    if trimmed.is_empty() {
        return Err("service name must be non-empty");
    }
    Ok(format!("{trimmed}: ok"))
}

#[cfg(test)]
mod tests {
    use super::format_health_banner;

    #[test]
    fn formats_valid_service() {
        assert_eq!(
            format_health_banner("{{RUST_CRATE}}"),
            Ok("{{RUST_CRATE}}: ok".to_owned()),
        );
    }

    #[test]
    fn rejects_empty_service() {
        assert_eq!(
            format_health_banner("   "),
            Err("service name must be non-empty"),
        );
    }
}
