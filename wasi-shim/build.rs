// With the `sqlite` feature: SQLite (the amalgamation from `sh scripts/install-native.sh sqlite`, in
// ~/.tin/sqlite-3.54.1/src or $TIN_SQLITE_SRC) and src/native/tinsql.c with its in-memory "tin" VFS, compiled to wasm by
// wasi-sdk's clang ($WASI_SDK_PATH, else ~/.tin/wasi-sdk-*) and linked into the shim. No OS layer and no libc
// malloc: the shim answers malloc/free/realloc from Tin's allocator and the file calls from its own (src/sqlite.rs).
use std::{env, path::PathBuf, process::Command};

fn main() {
    if env::var_os("CARGO_FEATURE_SQLITE").is_none() {
        return;
    }
    let home = PathBuf::from(env::var("HOME").unwrap());
    let src = env::var_os("TIN_SQLITE_SRC").map(PathBuf::from).unwrap_or_else(|| home.join(".tin/sqlite-3.54.1/src"));
    let sdk = env::var_os("WASI_SDK_PATH").map(PathBuf::from).or_else(|| {
        std::fs::read_dir(home.join(".tin")).ok()?.filter_map(|e| e.ok()).map(|e| e.path()).find(|p| p.file_name().map_or(false, |n| n.to_string_lossy().starts_with("wasi-sdk-")))
    });
    let sdk = sdk.expect("the sqlite shims need wasi-sdk (set WASI_SDK_PATH, or unpack it into ~/.tin)");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let clang = sdk.join("bin/clang");
    let sysroot = sdk.join("share/wasi-sysroot");
    let tinsql = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("../src/native/tinsql.c");
    let flags = [
        "--target=wasm32-wasip1", "-Os", "-c", "-mbulk-memory", "-mno-multivalue", "-mno-reference-types",
        "-DSQLITE_OS_OTHER=1", "-DSQLITE_THREADSAFE=0", "-DSQLITE_OMIT_LOAD_EXTENSION", "-DSQLITE_DEFAULT_MEMSTATUS=0",
        "-DSQLITE_OMIT_DEPRECATED", "-DSQLITE_OMIT_SHARED_CACHE", "-DSQLITE_OMIT_PROGRESS_CALLBACK", "-DSQLITE_DQS=0",
        "-DSQLITE_OMIT_LOCALTIME", "-DSQLITE_4_BYTE_ALIGNED_MALLOC", "-DSQLITE_TEMP_STORE=3", "-DTSQ_MEMVFS",
    ];
    let mut objs = vec![];
    for (name, file) in [("sqlite3.o", src.join("sqlite3.c")), ("tinsql.o", tinsql.clone())] {
        let o = out.join(name);
        let st = Command::new(&clang)
            .args(flags)
            .arg(format!("--sysroot={}", sysroot.display()))
            .arg(format!("-I{}", src.display()))
            .arg(&file)
            .arg("-o")
            .arg(&o)
            .status()
            .expect("could not run wasi-sdk clang");
        assert!(st.success(), "compiling {} failed", file.display());
        objs.push(o);
    }
    let lib = out.join("libtinsql.a");
    let _ = std::fs::remove_file(&lib);
    let st = Command::new(sdk.join("bin/llvm-ar")).arg("rcs").arg(&lib).args(&objs).status().unwrap();
    assert!(st.success());
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=tinsql");
    println!("cargo:rerun-if-changed={}", tinsql.display());
    println!("cargo:rerun-if-changed={}", src.join("sqlite3.c").display());
}
