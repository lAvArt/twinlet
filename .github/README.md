# Release pins

- `rust-version`: the Rust toolchain the release workflow builds with. The build is reproducible on the CI runner (two
  CI runs gave the same hash); a local build of the same source differs, so installs use the CI-built asset and
  `runtime.lock.json` pins the CI hash.
- `zig.sha256`: SHA-256 of `zig-x86_64-linux-0.15.2.tar.xz` from ziglang.org (the musl C compiler for SQLite and the
  TLS library). The release workflow checks the download against it and fails closed on a mismatch.
- Third-party actions in `workflows/` are pinned by commit SHA, with the tag in a comment.
