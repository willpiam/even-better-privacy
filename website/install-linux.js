const command = document.getElementById("linux-install-command");
const button = document.getElementById("copy-linux-install");
const status = document.getElementById("linux-install-status");

button.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(command.textContent.trim());
    status.textContent = "Command copied.";
  } catch {
    const range = document.createRange();
    range.selectNodeContents(command);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = "Command selected. Copy it with Ctrl+C.";
  }
});
button.hidden = false;
