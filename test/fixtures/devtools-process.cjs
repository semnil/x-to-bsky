const fs = require("node:fs");

// A Node child speaking the pipe framing used by DevTools. No browser is started.
const mode = process.argv[2];
if (mode === "startup-failure") {
  process.stderr.write("fixture startup failure\n", () => process.exit(23));
} else {
  const input = fs.createReadStream(null, { fd: 3 });
  const output = fs.createWriteStream(null, { fd: 4 });
  const watchdog = setTimeout(() => process.exit(24), 15000);
  let buffer = "";
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\0")) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.method === "Browser.close") {
        if (mode === "exit-without-reply") {
          clearTimeout(watchdog);
          process.exit(0);
        }
        // The EOF mode deliberately leaves Browser.close unanswered.
      } else {
        output.write(JSON.stringify({ id: message.id, result: { ready: true } }) + "\0");
      }
    }
  });
  input.on("end", () => {
    clearTimeout(watchdog);
    process.exit(0);
  });
}
