// The CLI compiles this exact entry point once when the image is built.
// Keep the HTTP process alive if a plugin calls process.exit on bad input.
import build from "../quartz/.quartz-cache/transpiled-build.mjs"
import { Mutex } from "async-mutex"

const lock = new Mutex()
process.on("message", async ({ directory, output }) => {
  await build({
    directory, output, verbose: false, watch: false, serve: false,
    port: 8080, wsPort: 3001, concurrency: 1,
  }, lock, () => {})
  process.send("complete")
})
