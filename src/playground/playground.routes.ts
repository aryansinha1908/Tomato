import { fileURLToPath } from 'node:url';
import { Router } from 'express';

// A page to try the whole app by hand: it plays the customer, the restaurants, the riders and the
// payment provider, using only the public API. Plain HTML, CSS and JavaScript, so there's no build step.
// Vercel finds the files to deploy by looking for exactly this way of writing a path.
const files = {
  '/playground': fileURLToPath(new URL('./index.html', import.meta.url)),
  '/playground/app.js': fileURLToPath(new URL('./app.js', import.meta.url)),
  '/playground/style.css': fileURLToPath(new URL('./style.css', import.meta.url)),
};

export const playgroundRoutes = Router();

for (const [path, file] of Object.entries(files)) {
  playgroundRoutes.get(path, (_req, res) => {
    // Only our own files may run or load here, whatever text ends up on the page.
    res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
    res.sendFile(file, { dotfiles: 'allow' }); // else a project inside a folder such as .worktrees gets a 404
  });
}
