import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ThemeProvider } from "juce-ui";
import { Toaster } from "sonner";
// preflight Tailwind уже сбрасывает страницу, а сброс juce перекрыл бы утилиты shadcn,
// потому что он вне слоёв
import "juce-ui/fonts.css";
import "juce-ui/styles.css";
import "./index.css";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider defaultTheme="light" storageKey="aurum.theme">
      <App />
      <Toaster position="bottom-right" />
    </ThemeProvider>
  </StrictMode>,
);
