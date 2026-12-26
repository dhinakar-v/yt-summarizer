import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["coverage/", "dist/", ".venv/"] },
  js.configs.recommended,
  { files: ["src/extension/*.js"], languageOptions: { globals: { ...globals.browser, chrome: "readonly" } } },
  { files: ["src/helper/*.js"], languageOptions: { globals: globals.browser } },
  { files: ["tests/js/*.js"], languageOptions: { globals: { ...globals.browser, ...globals.node } } },
];
