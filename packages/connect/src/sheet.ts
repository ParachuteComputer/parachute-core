// The optional door sheet: one small <dialog> with the app's default door (one tap), the last door this browser
// used, and a box for another address. Plain elements and a few inline styles, so it brings no CSS framework and
// inherits the page's font. An app that wants its own UI uses `parachute.doorChoices()` and `signIn({ door })`.

export interface SheetChoice {
  label: string;
  door: string;
}

/** Show the sheet; resolves with the address chosen, or null if the person closed it. */
export function showDoorSheet(choices: SheetChoice[], doc: Document = document): Promise<string | null> {
  return new Promise((resolve) => {
    const d = doc.createElement("dialog");
    d.setAttribute("aria-label", "Sign in with Parachute");
    d.style.cssText = "border:1px solid #888;border-radius:12px;padding:20px;max-width:340px;font:inherit;color:inherit;background:Canvas";
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", css = ""): HTMLElementTagNameMap[K] => {
      const e = doc.createElement(tag);
      e.textContent = text;
      if (css) e.style.cssText = css;
      return e;
    };
    const done = (v: string | null) => {
      d.close();
      d.remove();
      resolve(v);
    };
    const btn = "display:block;width:100%;margin:6px 0;padding:10px;font:inherit;border:1px solid #666;border-radius:8px;cursor:pointer;text-align:left";
    d.append(el("p", "Sign in with Parachute", "margin:0 0 10px;font-weight:600"));
    for (const c of choices) {
      const b = el("button", c.label, btn + ";font-weight:600");
      b.type = "button";
      b.onclick = () => done(c.door);
      d.append(b);
    }
    const form = el("form", "", "margin:10px 0 0");
    const label = el("label", "Another address", "display:block;margin-bottom:4px");
    const input = el("input", "", "width:100%;box-sizing:border-box;padding:8px;font:inherit");
    input.placeholder = "parachute.example.com";
    input.required = true;
    label.append(input);
    const go = el("button", "Continue", btn);
    const cancel = el("button", "Cancel", btn + ";border-color:transparent");
    cancel.type = "button";
    cancel.onclick = () => done(null);
    form.onsubmit = (e) => {
      e.preventDefault();
      done(input.value.trim());
    };
    form.append(label, go, cancel);
    d.append(form);
    d.addEventListener("cancel", () => done(null));
    doc.body.append(d);
    d.showModal();
  });
}
