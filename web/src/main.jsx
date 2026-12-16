import React from "react";
import { createRoot } from "react-dom/client";
import { ensureLogin } from "./lib/auth.js";

// With logins on, the page signs in before anything asks the API (the browser may leave for
// the issuer here and come back). With logins off this is one small request.
try {
  await ensureLogin();
} catch (e) {
  document.body.textContent = `Sign-in failed: ${e.message}`;
  throw e;
}

const { Root } = await import("./root.jsx");
createRoot(document.getElementById("root")).render(<Root/>);
