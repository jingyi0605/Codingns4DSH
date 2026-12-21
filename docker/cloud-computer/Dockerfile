# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS node-runtime

FROM node:22-bookworm-slim AS daemon-build
WORKDIR /build/daemon
COPY daemon/package.json daemon/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY daemon/tsconfig.json ./
COPY daemon/src ./src
RUN npm run build && npm prune --omit=dev

FROM debian:bookworm-slim AS runtime

ARG DEBIAN_FRONTEND=noninteractive
ARG CLOUD_COMPUTER_VERSION=0.1.0
ARG CLOUD_COMPUTER_BUILD_SHA=

LABEL org.opencontainers.image.title="CodingNS4DSH Cloud Computer" \
  org.opencontainers.image.version="${CLOUD_COMPUTER_VERSION}" \
  org.opencontainers.image.revision="${CLOUD_COMPUTER_BUILD_SHA}" \
  org.opencontainers.image.licenses="GPL-3.0-or-later"

RUN rm -f /etc/apt/apt.conf.d/docker-clean \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    chromium \
    curl \
    dbus-x11 \
    ffmpeg \
    file \
    fonts-dejavu-core \
    fonts-liberation \
    fonts-noto-core \
    fonts-noto-cjk \
    fonts-noto-color-emoji \
    git \
    imagemagick \
    jq \
    mousepad \
    procps \
    python3 \
    ripgrep \
    sqlite3 \
    sudo \
    thunar \
    tini \
    tzdata \
    unzip \
    wget \
    x11-xserver-utils \
    xclip \
    xdotool \
    xdg-utils \
    xfce4-panel \
    xfce4-settings \
    xfce4-terminal \
    xfconf \
    xfdesktop4 \
    xfwm4 \
    xvfb \
    zip \
  && rm -rf /var/lib/apt/lists/*

# Install Node.js 22 LTS outside /usr/local so /usr/local remains a clean user-writable volume.
COPY --from=node-runtime /usr/local /usr/lib/cloud-computer/node
RUN ln -sf /usr/lib/cloud-computer/node/bin/node /usr/bin/node \
  && ln -sf /usr/lib/cloud-computer/node/bin/npm /usr/bin/npm \
  && ln -sf /usr/lib/cloud-computer/node/bin/npx /usr/bin/npx \
  && rm -rf /usr/local/*

# Create operational user `box` (uid 1000) and lock /computer-store to root:root 0700.
RUN groupadd --gid 1000 box \
  && useradd --uid 1000 --gid 1000 --home-dir /home/box --create-home --shell /bin/bash box \
  && mkdir -p /workspace /home/box/Downloads /home/box/Documents /home/box/Desktop /opt/cloud-computer/daemon /usr/lib/cloud-computer/bin /usr/share/cloud-computer-desktop \
  && mkdir -p /computer-store/blobs /computer-store/snapshots /computer-store/apt/archives/partial /computer-store/apt/lists/partial \
  && chown -R 1000:1000 /workspace /home/box /usr/local \
  && chown -R 0:0 /computer-store \
  && chmod 0700 /computer-store

# Move system chromium binary to internal tools dir; screen-launch invokes it safely.
RUN mv /usr/bin/chromium /usr/lib/cloud-computer/bin/google-chrome

# Copy daemon build artifacts and runtime dependencies.
COPY --from=daemon-build /build/daemon/package.json /opt/cloud-computer/daemon/package.json
COPY --from=daemon-build /build/daemon/node_modules /opt/cloud-computer/daemon/node_modules
COPY --from=daemon-build /build/daemon/dist /opt/cloud-computer/daemon/dist

# Copy scripts, desktop config, restricted sudoers, and apt/dpkg retention hooks.
COPY entrypoint.sh /usr/lib/cloud-computer/bin/entrypoint
COPY scripts/screen-launch /usr/lib/cloud-computer/bin/screen-launch
COPY desktop/config /usr/share/cloud-computer-desktop/config
COPY config/sudoers-apt /etc/sudoers.d/cloud-computer-apt
COPY config/apt-keep-installs.conf /etc/apt/apt.conf.d/90cloud-computer-keep-installs
COPY config/dpkg-keep-installs.cfg /etc/dpkg/dpkg.cfg.d/cloud-computer-keep-installs
COPY config/chromium-webgl /etc/chromium.d/cloud-computer-webgl

RUN chmod 0755 /usr/lib/cloud-computer/bin/entrypoint /usr/lib/cloud-computer/bin/screen-launch \
  && ln -sf /usr/lib/cloud-computer/bin/screen-launch /usr/bin/cloud-computer-screen-launch \
  && chown 0:0 /etc/sudoers.d/cloud-computer-apt /etc/chromium.d/cloud-computer-webgl \
  && chmod 0440 /etc/sudoers.d/cloud-computer-apt \
  && chmod 0644 /etc/chromium.d/cloud-computer-webgl \
  && visudo -c -f /etc/sudoers.d/cloud-computer-apt

# Record baseline packages at the end of image build for snapshot apt diff tracking.
RUN mkdir -p /usr/share/cloud-computer \
  && dpkg-query -W -f='${Package}\n' | sort > /usr/share/cloud-computer/apt-baseline

ENV LANG=C.UTF-8 \
  PATH=/usr/lib/cloud-computer/node/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  CLOUD_COMPUTER_VERSION=${CLOUD_COMPUTER_VERSION} \
  CLOUD_COMPUTER_BUILD_SHA=${CLOUD_COMPUTER_BUILD_SHA} \
  CLOUD_COMPUTER_PORT=8790 \
  CLOUD_COMPUTER_STORE_ROOT=/computer-store \
  CLOUD_COMPUTER_WORKSPACE=/workspace \
  CLOUD_COMPUTER_BOX_HOME=/home/box

WORKDIR /workspace
EXPOSE 8790

ENTRYPOINT ["tini", "--", "/usr/lib/cloud-computer/bin/entrypoint"]
CMD ["/usr/bin/node", "/opt/cloud-computer/daemon/dist/server.js"]
