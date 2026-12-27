FROM rust:1.100.1-bookworm@sha256:ee8a3230f0354f37138a93947f3e75893448215e160623e125340aa2da114b1d AS wasm-build

WORKDIR /workspace

RUN rustup target add wasm32-unknown-unknown \
    && cargo install wasm-pack --version 0.15.2 --locked

COPY Cargo.toml Cargo.lock ./
COPY crates/ ./crates/
COPY apps/desktop-gpui/Cargo.toml ./apps/desktop-gpui/Cargo.toml
COPY apps/desktop-gpui/src/ ./apps/desktop-gpui/src/

RUN wasm-pack build crates/edp-wasm --target web --out-dir ../../wasm-pkg --out-name edp_wasm

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS frontend-build

WORKDIR /app

COPY frontend/package*.json ./
RUN npm ci

COPY frontend/ ./
COPY --from=wasm-build /workspace/wasm-pkg ./src/generated/edp-wasm

RUN npm run build:frontend

FROM nginx:1.27-alpine@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10

COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=frontend-build /app/dist /usr/share/nginx/html

EXPOSE 80
