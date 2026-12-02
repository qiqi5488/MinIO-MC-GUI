use sha2::{Digest, Sha256};

fn main() {
    // mc.exe is embedded into the app (src/lib.rs). It is not in git, so make sure the copy in resources/ is the
    // expected one before building; see resources/README.md.
    println!("cargo:rerun-if-changed=resources/mc.exe");
    println!("cargo:rerun-if-changed=resources/mc.exe.sha256");
    // Listing files above stops cargo from re-running this script on other changes, so name the exe icon too.
    println!("cargo:rerun-if-changed=icons/icon.ico");
    let expected = std::fs::read_to_string("resources/mc.exe.sha256").expect("missing resources/mc.exe.sha256");
    let expected = expected.split_whitespace().next().unwrap_or_default().to_lowercase();
    let mc = std::fs::read("resources/mc.exe")
        .expect("missing src-tauri/resources/mc.exe; see src-tauri/resources/README.md");
    let actual = format!("{:x}", Sha256::digest(&mc));
    assert_eq!(actual, expected, "resources/mc.exe does not match resources/mc.exe.sha256");

    tauri_build::build()
}
