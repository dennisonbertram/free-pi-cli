// `free-cli-pi-webui` bin entry. Kept separate from main.ts so the server can
// be imported (and tested) without starting it.
import { main } from "./main";

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
