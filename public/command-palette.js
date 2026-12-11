import { escapeHtml } from "./markdown.js?v=20261211sidebarc";

export function bindCommandPalette({ dialog, input, list, getCommands, onError }) {
  let commands = [];
  let selected = 0;
  const run = (command) => {
    dialog.close();
    Promise.resolve().then(() => command.run()).catch(onError);
  };
  const render = () => {
    const query = input.value.trim().toLocaleLowerCase();
    commands = getCommands().filter((command) => {
      const label = globalThis.window?.AgentControlI18n?.t(command.label) || command.label;
      return `${label} ${command.label} ${command.detail || ""}`.toLocaleLowerCase().includes(query);
    });
    selected = 0;
    list.innerHTML = commands.map((command, index) => `<button type="button" data-command-index="${index}" class="command-palette-item${index === selected ? " is-selected" : ""}"><span>${escapeHtml(command.label)}</span>${command.detail ? `<small>${escapeHtml(command.detail)}</small>` : ""}${index === 0 && !query ? '<kbd data-shortcut-hint>N</kbd>' : ""}</button>`).join("");
  };
  const open = () => {
    input.value = "";
    render();
    dialog.showModal();
    input.focus();
  };
  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (dialog.open) dialog.close();
      else open();
    }
  });
  input.addEventListener("input", render);
  dialog.addEventListener("keydown", (event) => {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (!input.value && event.key.toLowerCase() === "n") {
      event.preventDefault();
      run(getCommands()[0]);
    } else if (event.key === "Enter" && commands[selected]) {
      event.preventDefault();
      run(commands[selected]);
    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && commands.length) {
      event.preventDefault();
      selected = (selected + (event.key === "ArrowDown" ? 1 : commands.length - 1)) % commands.length;
      [...list.children].forEach((item, index) => item.classList.toggle("is-selected", index === selected));
      list.children[selected].scrollIntoView({ block: "nearest" });
    }
  });
  list.addEventListener("click", (event) => {
    const button = event.target.closest("[data-command-index]");
    if (button) run(commands[Number(button.dataset.commandIndex)]);
  });
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
  return { open };
}
