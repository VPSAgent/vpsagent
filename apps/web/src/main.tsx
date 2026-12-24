import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { startStreamerMode } from "./streamer/mode";
import "./index.css";

const root = createRoot(document.getElementById("root")!);
startStreamerMode().then(
  () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  // Rather an empty page than one that shows everything during a stream.
  () => root.render(<p className="p-6">Streamer mode could not start. Reload this page.</p>),
);
