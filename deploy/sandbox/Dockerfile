FROM node:26.15.1-trixie-slim AS node
FROM ubuntu:26.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    tar \
    gzip \
    unzip \
    git \
    jq \
    libatomic1 \
    ripgrep \
    sqlite3 \
    python3 \
    python3-pip \
    python3-venv \
    python3-openpyxl \
    python3-pandas \
    python3-docx \
    python3-pypdf \
  && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/ /usr/local/
ENV HOME=/home/ovo \
    PYTHONUSERBASE=/home/ovo/.local \
    PATH=/home/ovo/.local/bin:${PATH} \
    PIP_USER=1 PIP_BREAK_SYSTEM_PACKAGES=1 PIP_NO_CACHE_DIR=1 PYTHONDONTWRITEBYTECODE=1 \
    NPM_CONFIG_PREFIX=/home/ovo/.local NPM_CONFIG_CACHE=/tmp/ovo-npm
RUN install -d -m 700 /home/ovo && install -d /workspaces/default
