fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=native/macos_avplayer.m");
        cc::Build::new()
            .file("native/macos_avplayer.m")
            .flag("-fobjc-arc")
            .compile("macos_avplayer");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=CoreMedia");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
    tauri_build::build()
}
