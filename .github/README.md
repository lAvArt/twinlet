# Release pins

- `rust-version`: the Rust toolchain the committed `runtime.lock.json` hashes were produced with (reproducible builds
  need the same compiler).
- `zig.sha256`: SHA-256 of `zig-x86_64-linux-0.15.2.tar.xz` from ziglang.org (the musl C compiler for SQLite and the
  TLS library). **Placeholder (64 zeros): the release workflow fails closed until the maintainer copies the value from
  https://ziglang.org/download/index.json** (it could not be fetched offline when this file was written).
