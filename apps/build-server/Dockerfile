# -- Stage 1: Build the Axum server binary --
FROM --platform=linux/amd64 rust:1.89-bookworm AS builder

ARG AGAVE_VERSION="4.3.2"

WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src/ src/

ENV SOLANA_VERSION=${AGAVE_VERSION}
RUN cargo build --release

# -- Stage 2: Final image with Solana toolchain --
FROM --platform=linux/amd64 ubuntu:24.04

# Agave 4.3.2 ships cargo-build-sbf 4.4.0. SBPF v3 needs cargo-build-sbf 4.2.0
# or later: from that version it links with `-z defs`. Agave 4.4 ships
# cargo-build-sbf 4.5.0, which prints a `warning:` line about its install path
# on every run; src/rendered.rs would show that line to the learner.
ARG AGAVE_VERSION="4.3.2"
ARG DEBIAN_FRONTEND="noninteractive"

# Ubuntu archive mirror for both the main and the security entries. apt still
# checks the signed Release files, so the mirror can't change a package. The
# grep fails the build when the base image's sources no longer match.
ARG UBUNTU_MIRROR="http://southamerica-east1.gce.archive.ubuntu.com/ubuntu/"
RUN sed -i \
      -e "s|http://archive.ubuntu.com/ubuntu/|${UBUNTU_MIRROR}|g" \
      -e "s|http://security.ubuntu.com/ubuntu/|${UBUNTU_MIRROR}|g" \
      /etc/apt/sources.list.d/ubuntu.sources \
    && ! grep -qE "//(archive|security)\.ubuntu\.com/" /etc/apt/sources.list.d/ubuntu.sources \
    && grep -q "${UBUNTU_MIRROR}" /etc/apt/sources.list.d/ubuntu.sources

# System dependencies for cargo-build-sbf
RUN apt-get update -qq && apt-get install -y -qq \
    curl build-essential pkg-config libssl-dev libudev-dev ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Non-root user with a fixed numeric UID so Cloud Run / Kubernetes
# `runAsNonRoot` and `--no-allow-unauthenticated` policies can pin it.
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin academy
USER 10001
WORKDIR /home/academy

# Install Rust toolchain (cargo is needed by cargo-build-sbf)
ENV RUSTUP_HOME="/home/academy/.rustup"
ENV CARGO_HOME="/home/academy/.cargo"
ENV PATH="${CARGO_HOME}/bin:/home/academy/.local/share/solana/install/active_release/bin:${PATH}"
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain 1.89.0

# Install Agave toolchain (includes cargo-build-sbf)
RUN sh -c "$(curl -sSfL https://release.anza.xyz/v${AGAVE_VERSION}/install)"

# Verify cargo and solana; check cargo-build-sbf by presence only — invoking
# `--version` resolves the DEFAULT platform-tools and would bake an unused
# toolchain into the image. The pre-cache step below is its real verification.
RUN cargo --version && command -v cargo-build-sbf && solana --version

# Copy template programs, then fetch platform-tools v1.56 (rustc 1.89, the
# anchor-lang 1.x MSRV; the minimum Anza gives for SBPF v3) into
# ~/.cache/solana and pre-cache all crates as SBPF v3. --arch and
# --tools-version MUST match the runtime invocation in src/build.rs (a test
# there compares them): baking as the academy user lands the toolchain and the
# compiled dependencies in the image, so the read-only-rootfs runtime finds
# both already present and never attempts an on-demand fetch.
COPY --chown=academy:academy programs/ programs/
RUN cargo-build-sbf --arch v3 --tools-version v1.56 --manifest-path programs/Cargo.toml

# Copy server binary LAST (code changes don't bust toolchain cache)
COPY --chown=academy:academy --from=builder /build/target/release/academy-build-server .

# Create builds directory.
# NOTE: /tmp is the ONLY path the server writes to at runtime (BUILDS_DIR).
# When the container runs with a read-only root filesystem (recommended — see
# deploy/cloudbuild.yaml), /tmp must be mounted as a writable in-memory volume.
RUN mkdir -p /tmp/academy-builds

# Defense-in-depth: strip every setuid/setgid bit baked into the image so a
# read-only root FS + no-new-privileges sandbox cannot be escalated through a
# stray privileged binary. Runs as root via a transient stage, then drops back.
USER root
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true
# Verify the strip actually worked: fail the image build if any setuid/setgid
# binary remains, so a future base-image change that breaks the strip above
# cannot pass unnoticed. Runs as root so the FS walk can traverse every dir.
RUN test -z "$(find / -xdev -type f -perm /6000 2>/dev/null)" \
    || (echo 'ERROR: setuid/setgid binaries remain after strip:' \
        && find / -xdev -type f -perm /6000 2>/dev/null && exit 1)
USER 10001

EXPOSE 8080

CMD ["./academy-build-server"]
