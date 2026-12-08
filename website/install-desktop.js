const platformPicker = document.getElementById("desktop-install-platforms");
const installPrompt = document.getElementById("desktop-install-prompt");
const platformOptions = Array.from(platformPicker.querySelectorAll("input"), (input) => {
  const panel = document.getElementById(input.getAttribute("aria-controls"));
  const command = panel.querySelector("code");
  const button = panel.querySelector("button");
  const status = panel.querySelector('[role="status"]');

  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(command.textContent.trim());
      status.textContent = "Command copied.";
    } catch {
      if (panel.hidden) return;
      const range = document.createRange();
      range.selectNodeContents(command);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = "Command selected. Copy the highlighted text.";
    }
  });
  button.hidden = false;
  return { input, panel, status };
});

function detectPlatform() {
  const reportedPlatform = navigator.userAgentData?.platform;
  const platform = reportedPlatform && reportedPlatform !== "Unknown"
    ? reportedPlatform
    : navigator.userAgent;
  if (/\b(?:Android|CrOS|Windows Phone)\b/i.test(platform)) return null;
  return platform.match(/\b(Windows|Linux)\b/i)?.[1].toLowerCase() ?? null;
}

function showSelectedPlatform() {
  installPrompt.hidden = platformOptions.some(({ input }) => input.checked);
  for (const { input, panel, status } of platformOptions) {
    panel.hidden = !input.checked;
    status.textContent = "";
  }
}

const detectedPlatform = detectPlatform();
for (const { input } of platformOptions) {
  input.checked = input.value === detectedPlatform;
}
platformPicker.addEventListener("change", showSelectedPlatform);
showSelectedPlatform();
platformPicker.hidden = false;
