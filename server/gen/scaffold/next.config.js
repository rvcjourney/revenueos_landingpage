/** @type {import('next').NextConfig} */
const nextConfig = {
  // Static export — no Node server at runtime. The generated site is a
  // plain out/ folder of pre-rendered HTML/CSS/JS, served the same way the
  // live pipeline's Vite-based sites already are (see vps-deploy-service).
  output: 'export',
  // Required for static export: next/image's built-in optimizer needs a
  // running server to resize images on demand, which a static export
  // doesn't have. Images are served as-is; sharp-based resizing already
  // happens upstream in the image pipeline before a file ever reaches
  // public/images/.
  images: { unoptimized: true },
  // Every route exports as <route>/index.html rather than <route>.html —
  // matches how a plain static file server (Caddy) resolves a directory
  // request, and avoids needing any server-side rewrite rules.
  trailingSlash: true,
};

module.exports = nextConfig;
