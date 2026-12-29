// The caller owns the write and the success / error state. All copy is plain text.
window.ImpUI = {
  confirm({ title, detail, action, cancel = "Cancel", destructive = false }) {
    if (document.querySelector("dialog:modal")) return Promise.resolve(false);
    const trigger = document.activeElement;
    const dialog = document.createElement("dialog");
    dialog.className = "modal";
    dialog.setAttribute("aria-labelledby", "imp-question");
    dialog.setAttribute("aria-describedby", "imp-consequence");
    dialog.innerHTML = `
      <form class="modal-box" method="dialog">
        <h2 id="imp-question"></h2>
        <p id="imp-consequence" class="muted"></p>
        <div class="modal-action">
          <button type="submit" class="btn btn-outline" value="cancel" autofocus></button>
          <button type="submit" class="btn" value="proceed"></button>
        </div>
      </form>`;
    dialog.querySelector("h2").textContent = title;
    dialog.querySelector("p").textContent = detail;
    const [back, proceed] = dialog.querySelectorAll("button");
    back.textContent = cancel;
    proceed.textContent = action;
    proceed.classList.add(destructive ? "btn-error" : "btn-primary");
    document.body.append(dialog);
    return new Promise(resolve => {
      dialog.addEventListener("close", () => {
        dialog.remove();
        if (trigger?.isConnected) trigger.focus({ preventScroll: true });
        resolve(dialog.returnValue === "proceed");
      }, { once: true });
      dialog.showModal();
      back.focus();
    });
  },

  // Keep the live region mounted, including after an empty search.
  status(region, message) {
    region.textContent = message;
  },
};
