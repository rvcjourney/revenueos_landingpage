# Previewing partials changes locally

1. Install [Node.js LTS](https://nodejs.org/) once, if you don't have it already.
2. From this repo's root, run:
   ```
   node .lpb/preview.js
   ```
3. Open http://localhost:5500 (or whatever port it prints, if 5500 is busy).
4. Edit `partials/head.html`, `partials/header.html`, or `partials/footer.html`, then refresh the browser — your change shows up immediately, stamped into every page, exactly as it will look once deployed.
5. Push to `main` when you're happy with it. The real deploy stamps the same way; nothing here ever writes to disk or needs a build step.
