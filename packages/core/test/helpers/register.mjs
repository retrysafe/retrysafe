// Lets plain Node run the TypeScript sources, which import siblings as "./x.js".
import { register } from "node:module";

register("./hooks.mjs", import.meta.url);
