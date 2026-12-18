# Nobar Proxy — Hugging Face Spaces Docker image.
# Free CPU Basic: 2 vCPU / 16GB RAM, public HTTPS URL, non-CF egress.
# HF routes traffic to the container port declared in README.md (app_port).

FROM oven/bun:1

WORKDIR /app

# No dependencies to install (single-file Bun service, stdlib only).
COPY index.ts .

# HF Spaces set PORT=7860; index.ts reads it (default 3005 for local dev).
ENV PORT=7860
EXPOSE 7860

CMD ["bun", "index.ts"]
