// Docs and landing page: copy buttons on code blocks. Loaded as a file (the CSP forbids inline scripts).
(() => {
  const copy = async (text, btn) => {
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Press Ctrl+C";
    }
    setTimeout(() => (btn.textContent = "Copy"), 1600);
  };
  for (const block of document.querySelectorAll(".code, .terminal, .tabs .panel")) {
    const pre = block.querySelector("pre");
    if (!pre || !navigator.clipboard) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "copy-btn";
    btn.textContent = "Copy";
    btn.setAttribute("aria-label", "Copy code to clipboard");
    // Terminal blocks show "$ " prompts; copy only the commands.
    btn.addEventListener("click", () => copy(pre.innerText.replace(/^\$ /gm, "").replace(/\n+$/, ""), btn));
    block.classList.add("has-copy");
    block.append(btn);
  }
})();
