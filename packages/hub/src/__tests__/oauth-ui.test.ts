import { describe, expect, test } from "bun:test";
import {
  type AuthorizeFormParams,
  VAULT_PICK_ACCOUNT,
  escapeHtml,
  renderApprovePending,
  renderConsent,
  renderError,
  renderHiddenInputs,
  renderLogin,
  renderNotFoundPage,
  renderUnknownClient,
  substituteVaultDisplay,
} from "../oauth-ui.ts";

const PARAMS: AuthorizeFormParams = {
  clientId: "client-abc",
  redirectUri: "https://app.example/cb",
  responseType: "code",
  scope: "vault:read vault:admin",
  codeChallenge: "ch",
  codeChallengeMethod: "S256",
  state: "xyz",
  resource: null,
};

const CSRF = "csrf-token-fixture";

describe("escapeHtml", () => {
  test("escapes the five HTML metacharacters", () => {
    expect(escapeHtml(`<script>alert("x&y'z")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&amp;y&#39;z&quot;)&lt;/script&gt;",
    );
  });
});

describe("renderHiddenInputs", () => {
  test("emits one hidden input per non-state field, plus state when present", () => {
    const html = renderHiddenInputs(PARAMS);
    expect(html).toContain('name="client_id" value="client-abc"');
    expect(html).toContain('name="redirect_uri" value="https://app.example/cb"');
    expect(html).toContain('name="response_type" value="code"');
    expect(html).toContain('name="scope" value="vault:read vault:admin"');
    expect(html).toContain('name="code_challenge" value="ch"');
    expect(html).toContain('name="code_challenge_method" value="S256"');
    expect(html).toContain('name="state" value="xyz"');
  });

  test("omits state input when state is null", () => {
    const html = renderHiddenInputs({ ...PARAMS, state: null });
    expect(html).not.toContain('name="state"');
  });

  test("escapes hostile values into hidden inputs", () => {
    const html = renderHiddenInputs({
      ...PARAMS,
      state: `"><script>alert(1)</script>`,
      // RFC 8707 resource is round-tripped through a hidden input too, so a
      // hostile value must be escaped the same way.
      resource: `"><script>alert(2)</script>`,
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<script>alert(2)</script>");
    expect(html).toContain("&lt;script&gt;");
    // The resource value is emitted as a hidden input (escaped).
    expect(html).toContain('name="resource"');
    expect(html).toContain("alert(2)");
  });
});

describe("renderLogin", () => {
  test("contains form, hidden inputs, and a Sign in submit", () => {
    const html = renderLogin({ params: PARAMS, csrfToken: CSRF });
    expect(html).toContain('action="/oauth/authorize"');
    expect(html).toContain('name="__action" value="login"');
    expect(html).toContain('name="username"');
    expect(html).toContain('name="password"');
    expect(html).toContain("Sign in");
    // Hidden state echoed
    expect(html).toContain('name="state" value="xyz"');
    // Brand styling present
    expect(html).toContain("Parachute");
  });

  test("renders an error banner when errorMessage is set", () => {
    const html = renderLogin({ params: PARAMS, csrfToken: CSRF, errorMessage: "bad pw" });
    expect(html).toContain("error-banner");
    expect(html).toContain("bad pw");
  });

  test("escapes the error message", () => {
    const html = renderLogin({
      params: PARAMS,
      csrfToken: CSRF,
      errorMessage: "<script>x</script>",
    });
    expect(html).not.toContain("<script>x</script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("renderConsent", () => {
  // SECURITY (T-476 stranger walk): the per-scope checkboxes sat outside the <form>, so a browser posted none of them,
  // and the submit handler's no-granted_scope fallback granted every requested scope: unticking admin did nothing.
  test("each requested scope's checkbox is inside the consent form, so an unticked one is not posted", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "Claude",
      scopes: ["vault:read", "vault:write", "vault:admin"],
    });
    const open = html.indexOf('class="auth-form consent-form"');
    const close = html.indexOf("</form>", open);
    expect(open).toBeGreaterThan(-1);
    const boxes = [...html.matchAll(/<input type="checkbox" name="granted_scope"/g)].map((m) => m.index ?? -1);
    expect(boxes.length).toBe(3);
    for (const at of boxes) {
      expect(at).toBeGreaterThan(open);
      expect(at).toBeLessThan(close);
    }
  });

  test("each row says which vault or surface it is for: the words of a scope leave the name out", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["surface:blog:write", "surface:shop:write", "surface:*:read", "vault:work:read"],
      ungrantableScopes: { "surface:shop:write": "Not yours to give." },
      grantableExtras: ["vault:home:admin"],
    });
    const above = html.split('<details class="technical-details"')[0]!;
    for (const said of ["Surface: <code>blog</code>", "Surface: <code>shop</code>", "Every surface", "Vault: <code>work</code>", "Vault: <code>home</code>"]) expect(above).toContain(said);
  });

  describe("held to types", () => {
    const held = (types: Partial<NonNullable<Parameters<typeof renderConsent>[0]["types"]>>, scopes = ["vault:work:read"]) =>
      renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "App", scopes, types: { names: ["task"], until: new Date("2027-01-02T00:00:00Z"), ...types } });
    const words = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

    test("the page says in plain words what is asked, and to untick; scope strings are in Technical details only", () => {
      const html = held({ paths: ["Todo/"] });
      expect(words(html)).toContain("Untick anything you do not want to share. Read your task records");
      expect(words(held({}, ["vault:work:write"]))).toContain("Read, create, change and delete your task records");
      expect(words(held({ names: ["task", "note"] }))).toContain("Read records of the types below");
      const [above, details] = html.split('<details class="technical-details"') as [string, string];
      expect(words(above)).not.toContain("vault:work:read");
      expect(words(above)).toContain("Vault: work");
      expect(details).toContain("vault:work:read");
    });

    test("it says to untick only where something is ticked, and a level the person can't give is in the same words", () => {
      expect(words(held({ pickIn: { vault: "work", unnamable: 0 } }))).not.toContain("Untick anything");
      expect(words(renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "App", scopes: ["vault:work:admin"] }))).not.toContain("Untick anything");
      const html = renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "App", scopes: ["vault:work:read", "vault:work:write"], ungrantableScopes: { "vault:work:write": "You can only read." }, types: { names: ["task"], until: new Date() } });
      expect(words(html)).not.toContain("whole vault");
      expect(words(html)).toContain("Read, create, change and delete your task records. Unavailable You can only read.");
      const none = renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "App", scopes: ["vault:work:write"], ungrantableScopes: { "vault:work:write": "You can only read." }, types: { names: ["task", "note"], paths: ["Todo/"], until: new Date() } });
      expect(words(none)).toContain("delete your task , note records in Todo/ and the folders inside."); // the page lists no types then
      const back = (scopes: string[]) => words(renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "App", scopes: ["vault:work:admin"], cardError: "grant_failed", ticked: { scopes, extras: [], types: [], paths: [] } }));
      // a page that came back says what to do in its own words, which may be to tick
      expect(back(["vault:work:admin"])).not.toContain("Untick anything");
    });

    test("the folder is named beside its limit, on the page an app asks with and the one a person picks on", () => {
      for (const pickIn of [undefined, { vault: "work", unnamable: 0 }]) expect(words(held({ paths: ["Todo/"], ...(pickIn ? { pickIn } : {}) }))).toContain("in Todo/ and the folders inside");
    });

    test("two folders that differ only in their spaces look different: every folder is drawn with its spaces kept, and wraps", () => {
      const html = held({ paths: ["Project A/", "Project  A/"] });
      expect(html).toMatch(/\.folder-name \{[^}]*white-space: break-spaces;[^}]*overflow-wrap: anywhere;/);
      for (const f of ["Project A/", "Project  A/"]) expect(html).toContain(`<code class="folder-name">${f}</code>`);
      for (const paths of [["Project  A/"], ["Project  A/", "B/"]]) {
        const drawn = held({ paths }).replace(/value="[^"]*"/g, "").split("Project  A/").slice(0, -1);
        expect(drawn.length).toBeGreaterThan(0);
        for (const before of drawn) expect(before).toEndWith('<code class="folder-name">');
      }
    });
  });

  test("a scope with no built-in words keeps a ticked box: a consent that posts its ticks must not drop it", () => {
    const html = renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "App", scopes: ["vault:read", "mystery.module:do-thing"] });
    expect(html).toContain('<input type="checkbox" name="granted_scope" value="mystery.module:do-thing" checked />');
    expect(html).toContain('<input type="hidden" name="granted_scope_present" value="1" />');
  });

  test("the approve-client page shows the asked scopes read-only: no box there chooses anything", () => {
    const html = renderApprovePending({ clientName: "App", clientId: "c", redirectUris: ["https://app.example/cb"], requestedScopes: ["vault:read", "account:self:admin"], requestedVault: null, hubOrigin: "https://hub.example", approveForm: null, loginNextUrl: "/" } as unknown as Parameters<typeof renderApprovePending>[0]);
    expect(html).not.toContain('name="granted_scope"');
  });

  test("shows client name, client_id, and a row per scope", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "client-abc",
      clientName: "MyApp",
      scopes: ["vault:read", "vault:admin"],
    });
    // Page h1: "Approve <client>?" per design-system.md §5 verb canon
    // (Workstream I, 2026-05-25 — was "Authorize <client>?").
    expect(html).toContain("Approve");
    expect(html).toContain("MyApp");
    expect(html).toContain("client-abc");
    expect(html).toContain("vault:read");
    expect(html).toContain("vault:admin");
    // Scope explanations from the registry
    expect(html).toContain("Read the whole vault");
    // hub#689 Leg 1: the admin label enumerates the concrete grants — and
    // leads with tag-schema management, which is the most common legitimate
    // reason an MCP client needs admin at all.
    expect(html).toContain("Read and write everything, plus");
    expect(html).toMatch(/manage the tag schema/i);
  });

  test("highlights admin scopes with a danger color and badge", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:admin"],
    });
    expect(html).toContain("scope-admin");
    expect(html).toContain("badge-admin");
  });

  test("renders unknown scopes verbatim with a muted explanation", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["mystery.module:do-thing"],
    });
    expect(html).toContain("scope-unknown");
    expect(html).toContain("mystery.module:do-thing");
    expect(html).toContain("no built-in description");
    // Unknown is UNASSESSED, not low. `forcesExplicitConsent` fails closed on a
    // scope with no explanation, so the row the user reads must carry the same
    // posture the gate does rather than presenting it as ordinary.
    expect(html).toContain("risk-elevated");
  });

  // An `elevated` `account:*` scope used to render indistinguishably from
  // `vault:<name>:write` — same `write` badge, and the consequence line fired
  // only at `high`. One reaches a single vault; the other reaches every vault
  // in the account. The words have to say which.
  test("account:self:write gets the account-wide consequence line; vault:work:write does not", () => {
    const accountHtml = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["account:self:write"],
    });
    expect(accountHtml).toContain("Account-wide.");
    expect(accountHtml).toContain("every vault in this account");
    // But it must NOT borrow the high tier's warning: the write tier's own
    // label promises it cannot mint credentials that outlive the app's access.
    expect(accountHtml).not.toContain("keep working even after you disconnect");
    // Danger red stays reserved for `high`, so red keeps meaning one thing.
    // (Assert on the rendered BADGE, not the class name — the stylesheet
    // inlines a `.badge-danger` rule on every page.)
    expect(accountHtml).not.toContain(`badge-danger">account-wide`);

    const vaultHtml = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:work:write"],
    });
    expect(vaultHtml).not.toContain("Account-wide.");
  });

  test("account:self:admin keeps the high-risk account-wide warning and danger badge", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["account:self:admin"],
    });
    expect(html).toContain("Account-wide.");
    expect(html).toContain("keep working even after you disconnect");
    expect(html).toContain(`badge-danger">account-wide`);
  });

  test("an unknown grantable extra is offered as elevated, not low", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      grantableExtras: ["mystery.module:do-thing"],
    });
    expect(html).toContain("mystery.module:do-thing");
    expect(html).toContain("risk-elevated extra-scope");
    expect(html).not.toContain("risk-low extra-scope");
  });

  test("a no-scope request says the token would do nothing, and points at the picker", () => {
    // A client may legally omit `scope` (RFC 6749 §3.3) and MCP clients often
    // do. This used to read "the app gets a session token only", which
    // described a ZERO-SCOPE token as though it were a normal outcome — the
    // user approved, got a credential, and nothing worked.
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: [],
    });
    expect(html).toContain("scope-empty");
    expect(html).toMatch(/won't be able to do anything/i);
  });

  test("a no-scope request opens the additional-access picker by default", () => {
    // When the client asked for nothing, the checklist is the ONLY path to a
    // working token — so it starts expanded rather than collapsed.
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: [],
      grantableExtras: ["vault:read", "account:self:admin"],
    });
    expect(html).toMatch(/<details class="extras" open/);
    expect(html).toContain('name="extra_scope"');
  });

  test("extras are COLLAPSED and never pre-checked when the client did request scopes", () => {
    // Pre-ticking a permission isn't consent, and the section exists mainly to
    // make high-risk scopes reachable — so nothing is selected for the user.
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      grantableExtras: ["vault:admin", "account:self:admin"],
    });
    expect(html).toContain('<details class="extras" >');
    expect(html).not.toMatch(/name="extra_scope"[^>]*checked/);
  });

  test("a high-risk extra carries its consequence, not just a colour", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      grantableExtras: ["account:self:admin"],
    });
    expect(html).toContain("risk-high");
    expect(html).toMatch(/keep working even after you disconnect/i);
  });

  test("no grantable extras → no section at all", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      grantableExtras: [],
    });
    expect(html).not.toContain('class="extras"');
  });

  test("includes Approve and Deny buttons posting __action=consent", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: [],
    });
    expect(html).toContain('name="__action" value="consent"');
    expect(html).toContain('name="approve" value="yes"');
    expect(html).toContain('name="approve" value="no"');
  });

  test("escapes a hostile client name", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "<img src=x onerror=alert(1)>",
      scopes: [],
    });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });

  test("renders a vault picker when vaultPicker is set", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      vaultPicker: { unnamedVerbs: ["read"], availableVaults: ["work", "personal"] },
    });
    expect(html).toContain("Pick a vault");
    expect(html).toContain('name="vault_pick" value="work"');
    expect(html).toContain('name="vault_pick" value="personal"');
    expect(html).toContain(`name="vault_pick" value="${VAULT_PICK_ACCOUNT}"`);
    // Whole-account is the free-picker default, not the first vault.
    expect(html).toMatch(new RegExp(`name="vault_pick" value="${VAULT_PICK_ACCOUNT}" checked`));
    expect(html).not.toMatch(/name="vault_pick" value="work" checked/);
  });

  test("escapes a hostile vault name in the picker", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      vaultPicker: {
        unnamedVerbs: ["read"],
        availableVaults: [`evil"><script>alert(1)</script>`],
      },
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&quot;&gt;&lt;script&gt;");
  });

  test("disables the Approve button when no vaults exist", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      vaultPicker: { unnamedVerbs: ["read"], availableVaults: [] },
    });
    expect(html).toContain("no vaults exist");
    expect(html).toContain('value="yes" class="btn btn-primary" disabled');
  });

  test("disables Approve + shows copy when user can't authorize (hub#431)", () => {
    const html = renderConsent({
      params: { ...PARAMS, scope: "vault:work:read" },
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:work:read"],
      userCanAuthorizeRequest: false,
    });
    expect(html).toContain("You have no assigned vaults");
    expect(html).toContain("ask the hub admin".replace("ask", "Ask"));
    expect(html).toContain('value="yes" class="btn btn-primary" disabled');
  });

  test("leaves Approve enabled when userCanAuthorizeRequest is true (hub#431)", () => {
    const html = renderConsent({
      params: { ...PARAMS, scope: "vault:work:read" },
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:work:read"],
      userCanAuthorizeRequest: true,
    });
    expect(html).not.toContain("You have no assigned vaults");
    expect(html).not.toContain('value="yes" class="btn btn-primary" disabled');
  });

  test("never renders the retired verb selector", () => {
    const html = renderConsent({
      params: { ...PARAMS, scope: "vault:read" },
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      vaultPicker: { unnamedVerbs: ["read"], availableVaults: ["work"], lockedVault: "work" },
    });
    expect(html.match(/name="verb_select"/g) ?? []).toHaveLength(0);
  });

  test("locked picker defaults to the assigned vault and offers whole-account", () => {
    const html = renderConsent({
      params: { ...PARAMS, scope: "vault:read" },
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      vaultPicker: { unnamedVerbs: ["read"], availableVaults: ["work"], lockedVault: "work" },
    });
    expect(html).toMatch(/name="vault_pick" value="work" checked/);
    expect(html).toContain(`name="vault_pick" value="${VAULT_PICK_ACCOUNT}"`);
    expect(html).toContain("All assigned vaults");
    expect(html).not.toContain('<input type="hidden" name="vault_pick"');
    expect(VAULT_PICK_ACCOUNT).toContain(":");
  });

  // hub#314 — same-hub vs external trust marker. The `.badge-trust-*` class
  // names are always present in the inlined <style> block, so assertions target
  // the RENDERED ELEMENT form (`class="badge badge-trust-*"`) + the copy text,
  // which only appear in the consent body when the marker actually renders.
  test("renders the first-party trust marker for a same-hub client", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      sameHub: true,
    });
    expect(html).toContain('class="badge badge-trust-same-hub"');
    expect(html).toContain(">First-party<");
    expect(html).toContain("Registered through this hub");
    // The external badge / copy must NOT appear for a same-hub client.
    expect(html).not.toContain('class="badge badge-trust-external"');
    expect(html).not.toContain("registered itself");
  });

  // T-476 claudereal: admin starts unticked and says why it is powerful, for every app.
  test("an admin row starts unticked with the powerful line; read and write stay ticked", () => {
    const html = renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "Claude", scopes: ["vault:work:read", "vault:work:write", "vault:work:admin"], sameHub: false });
    expect(html).toContain('<input type="checkbox" name="granted_scope" value="vault:work:read" checked />');
    expect(html).toContain('<input type="checkbox" name="granted_scope" value="vault:work:write" checked />');
    expect(html).toContain('<input type="checkbox" name="granted_scope" value="vault:work:admin" />');
    expect(html).toContain("<strong>Powerful.</strong> The app could change how the vault works and make keys of its own. Tick it only if you want this app to manage the vault.");
  });
  test("Parachute's own app gets admin unticked too: a name earns no tick", () => {
    const html = renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "Parachute", scopes: ["vault:work:admin"], sameHub: false, parachuteApp: "device" });
    expect(html).toContain('<input type="checkbox" name="granted_scope" value="vault:work:admin" />');
  });
  // T-476 pre.3: a page with nothing drawn ticked says so to the hub, which draws it again rather than deny
  test("a page that draws nothing ticked carries drawn_unticked; one with a ticked row doesn't", () => {
    const only = renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "Parachute", scopes: ["vault:work:admin"], sameHub: false });
    expect(only).toContain('<input type="hidden" name="drawn_unticked" value="1" />');
    expect(only).not.toContain("Nothing was ticked");
    const mixed = renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "Claude", scopes: ["vault:work:read", "vault:work:admin"], sameHub: false });
    expect(mixed).not.toContain('name="drawn_unticked"');
    const again = renderConsent({ params: PARAMS, csrfToken: CSRF, clientId: "c", clientName: "Parachute", scopes: ["vault:work:admin"], sameHub: false, nothingTicked: true });
    expect(again).toContain('<p class="error-banner" role="alert">Nothing was ticked, so nothing was granted.');
  });
  test("the sign-in page before consent says admin is powerful, with nothing to tick", () => {
    const html = renderApprovePending({ clientName: "Claude", clientId: "c", redirectUris: ["https://app.example/cb"], requestedScopes: ["vault:read", "vault:admin"], requestedVault: null, hubOrigin: "https://hub.example", approveForm: null, loginNextUrl: "/" } as unknown as Parameters<typeof renderApprovePending>[0]);
    expect(html).toContain("<strong>Powerful.</strong>");
    expect(html).not.toContain("Tick it only");
  });

  // T-476: plain words for an app that registered itself (claude.ai always does), no "External", "third-party" or red.
  test("renders the self-registered trust marker for a DCR client, in plain words", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      sameHub: false,
    });
    expect(html).toContain('class="badge badge-trust-external"');
    expect(html).toContain(">Self-registered<");
    expect(html).toContain("It registered itself when you connected it. Approve if you started this connection.");
    expect(html).not.toContain(">External<");
    expect(html).not.toContain("third-party");
    // The first-party badge / copy must NOT appear for an external client.
    expect(html).not.toContain('class="badge badge-trust-same-hub"');
    expect(html).not.toContain("Registered through this hub");
  });

  // T-476: Parachute's own app (a Parachute-looking name with only first-party redirects, `parachuteAppHome`) said
  // "External: a third-party app" and "goes to the company that runs it". A walker nearly pressed Deny.
  test("Parachute's own app on this device: a plain marker, not self-registered, no company line", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "Parachute",
      scopes: ["vault:work:read"],
      sameHub: false,
      parachuteApp: "device",
    });
    expect(html).toContain("Parachute's app on this device: it returns only here.");
    expect(html).not.toContain('class="badge badge-trust-external"');
    expect(html).not.toContain("registered itself");
    expect(html).not.toContain("company that runs it");
  });

  test("Parachute's own app on a first-party address that isn't this device: says so, no company line", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "Parachute",
      scopes: ["vault:work:read"],
      sameHub: true,
      parachuteApp: "elsewhere",
    });
    expect(html).toContain("it returns only to the address above.");
    expect(html).not.toContain("on this device: it returns");
    expect(html).not.toContain("company that runs it");
  });

  test("any other app keeps the self-registered marker and the company line", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "Claude Code",
      scopes: ["vault:work:read"],
      sameHub: false,
    });
    expect(html).toContain('class="badge badge-trust-external"');
    expect(html).toContain("What this app reads from your vault goes to the company that runs it.");
  });

  test("renders no trust marker when provenance is unknown (sameHub omitted)", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      // sameHub omitted → undefined → no badge
    });
    expect(html).not.toContain('class="trust-marker');
    expect(html).not.toContain('class="badge badge-trust-same-hub"');
    expect(html).not.toContain('class="badge badge-trust-external"');
  });
});

describe("renderError", () => {
  test("renders a card with title and message", () => {
    const html = renderError({ title: "Boom", message: "something blew up", status: 400 });
    expect(html).toContain("Boom");
    expect(html).toContain("something blew up");
    expect(html).toContain('class="card"');
    // Brand mark visible so the user knows where they are
    expect(html).toContain("Parachute");
  });

  test("escapes hostile title + message", () => {
    const html = renderError({
      title: "<script>1</script>",
      message: '"><img>',
      status: 400,
    });
    expect(html).not.toContain("<script>1</script>");
    expect(html).not.toContain('"><img>');
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("renderNotFoundPage (closes hub#392)", () => {
  test("renders a branded full-page HTML doc with a path back to /", () => {
    const html = renderNotFoundPage("/some-missing-route");
    expect(html).toStartWith("<!doctype html>");
    expect(html).toContain("<title>Not found");
    expect(html).toContain("Not found");
    // Brand mark — the operator sees this is a Parachute page, not just a generic 404
    expect(html).toContain("pc-brand-mark-clip-not-found");
    expect(html).toContain("Parachute");
    // The CTA back to hub home
    expect(html).toContain('href="/"');
    expect(html).toContain("Go to hub home");
  });

  test("echoes + escapes the requested pathname in the message", () => {
    const html = renderNotFoundPage("/this-page-does-not-exist");
    expect(html).toContain("/this-page-does-not-exist");
  });

  test("escapes hostile pathnames", () => {
    const html = renderNotFoundPage('/"><script>alert(1)</script>');
    expect(html).not.toContain('"><script>alert(1)</script>');
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("renderUnknownClient", () => {
  test("escapes the client_id into the page", () => {
    const html = renderUnknownClient({
      clientId: "<img src=x>",
      selfOriginRedirectPath: null,
    });
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).not.toContain("<img src=x>");
  });

  test("renders the recovery button when selfOriginRedirectPath is set", () => {
    const html = renderUnknownClient({
      clientId: "stale-id",
      selfOriginRedirectPath: "/notes/oauth/callback",
    });
    expect(html).toContain('id="unknown-client-reset"');
    expect(html).toContain('data-target="/notes/oauth/callback"');
    // The inline JS clears the Notes-side DCR cache prefix.
    expect(html).toContain("'lens:dcr:'");
  });

  test("escapes selfOriginRedirectPath into the data-target attribute", () => {
    const html = renderUnknownClient({
      clientId: "id",
      selfOriginRedirectPath: '/x"><script>alert(1)</script>',
    });
    expect(html).not.toContain("><script>alert(1)</script>");
    expect(html).toContain("&quot;");
  });

  test("omits the recovery button when selfOriginRedirectPath is null", () => {
    const html = renderUnknownClient({
      clientId: "stale-id",
      selfOriginRedirectPath: null,
    });
    expect(html).not.toContain('id="unknown-client-reset"');
    expect(html).not.toContain("'lens:dcr:'");
    // Static fallback help text still surfaces.
    expect(html).toContain("close this window");
  });
});

describe("substituteVaultDisplay", () => {
  test("undefined → leaves the scope untouched", () => {
    expect(substituteVaultDisplay("vault:read", undefined)).toBe("vault:read");
  });

  test("named vault → substitutes vault:<name>:<verb>", () => {
    expect(substituteVaultDisplay("vault:read", "work")).toBe("vault:work:read");
    expect(substituteVaultDisplay("vault:write", "default")).toBe("vault:default:write");
  });

  test("null → renders a <TBD> placeholder for the consent picker", () => {
    expect(substituteVaultDisplay("vault:read", null)).toBe("vault:<TBD>:read");
  });

  test("non-vault scope passes through regardless of displayVault", () => {
    expect(substituteVaultDisplay("scribe:transcribe", "work")).toBe("scribe:transcribe");
    expect(substituteVaultDisplay("channel:send", null)).toBe("channel:send");
  });

  test("already-named vault scope passes through (caller specified the vault)", () => {
    expect(substituteVaultDisplay("vault:other:read", "work")).toBe("vault:other:read");
  });

  test("vault admin (vault:admin) gets the same named display as other verbs", () => {
    expect(substituteVaultDisplay("vault:admin", "work")).toBe("vault:work:admin");
  });

  test("'*' → renders the wildcard display form (vault:*:<verb>)", () => {
    // Approve-time rendering: no vault has been picked yet (the consent
    // picker hasn't run), but rendering the raw `vault:read` form implies
    // unrestricted full-vault access. The wildcard signals "scope will be
    // narrowed to a specific vault at consent" — mirrors the SPA's
    // `/admin/approve-client/<id>` view.
    expect(substituteVaultDisplay("vault:read", "*")).toBe("vault:*:read");
    expect(substituteVaultDisplay("vault:write", "*")).toBe("vault:*:write");
  });

  test("'*' → non-vault scopes still pass through unchanged", () => {
    expect(substituteVaultDisplay("scribe:transcribe", "*")).toBe("scribe:transcribe");
    expect(substituteVaultDisplay("channel:send", "*")).toBe("channel:send");
  });

  test("'*' → already-named vault scopes pass through (caller specified the vault)", () => {
    expect(substituteVaultDisplay("vault:work:read", "*")).toBe("vault:work:read");
    expect(substituteVaultDisplay("vault:other:write", "*")).toBe("vault:other:write");
  });
});

describe("renderConsent displayVault substitution", () => {
  test("non-admin user (lockedVault) → consent shows vault:<assigned>:<verb>", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read", "vault:write"],
      vaultPicker: {
        unnamedVerbs: ["read", "write"],
        availableVaults: ["my-vault"],
        lockedVault: "my-vault",
      },
      displayVault: "my-vault",
    });
    expect(html).toContain("vault:my-vault:read");
    expect(html).toContain("vault:my-vault:write");
    // each row names the vault in words; the scopes are in Technical details, never in the unnamed form
    expect(html.match(/Vault: <code>my-vault<\/code>/g)).toHaveLength(2);
    expect(html).toContain("<dd><code>vault:my-vault:read vault:my-vault:write</code></dd>");
  });

  test("admin user, single-vault hub → picker pre-checks the only vault, consent shows it", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      vaultPicker: { unnamedVerbs: ["read"], availableVaults: ["default"] },
      displayVault: "default",
    });
    expect(html).toContain("Vault: <code>default</code>");
    expect(html).toContain("<dd><code>vault:default:read</code></dd>");
  });

  test("admin user, multi-vault hub → displayVault=null says the vault is picked below", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
      vaultPicker: { unnamedVerbs: ["read"], availableVaults: ["work", "personal"] },
      displayVault: null,
    });
    expect(html).not.toContain("TBD");
    expect(html).toContain("scope-pending-note");
    expect(html).toContain("A specific vault is picked below");
    // explainScope label still resolves via the verb-form lookup.
    expect(html).toContain("Read the whole vault");
  });

  test("admin displayVault substitution includes the admin verb", () => {
    const html = renderConsent({
      params: { ...PARAMS, scope: "vault:admin" },
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:admin"],
      displayVault: "u",
    });
    expect(html).toContain("Vault: <code>u</code>");
    expect(html).toContain("<dd><code>vault:u:admin</code></dd>");
  });

  test("display-normalized duplicate vault scopes render one row", () => {
    const html = renderConsent({
      params: { ...PARAMS, scope: "vault:read vault:unforced:read" },
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read", "vault:unforced:read"],
      displayVault: "unforced",
    });
    expect((html.match(/<li class="scope/g) ?? []).length).toBe(1);
  });

  test("displayVault undefined preserves the legacy raw form (no substitution)", () => {
    // The existing oauth-ui.test.ts cases call renderConsent without
    // displayVault — confirming the back-compat shape stays.
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:read"],
    });
    expect(html).toContain("vault:read");
  });
});

describe("renderApprovePending unauthenticated CTAs", () => {
  const COMMON = {
    clientName: "MyApp",
    clientId: "client-xyz",
    redirectUris: ["https://app.example/cb"],
    requestedScopes: ["vault:read"],
    hubOrigin: "https://hub.example.com",
  };

  test("without loginNextUrl: Sign in CTA falls back to /admin/approve-client/<id>", () => {
    // Back-compat fallback for callers that don't have an in-flight OAuth
    // URL to resume (e.g. direct share-page entry). The SPA approve path
    // approves the client but discards any OAuth context — fine here
    // because there's no OAuth flow to discard.
    const html = renderApprovePending(COMMON);
    expect(html).toMatch(/approve-signin-cta">\s*Sign in\s*<\/a>/);
    const expectedHref = `/login?next=${encodeURIComponent("/admin/approve-client/client-xyz")}`;
    expect(html).toContain(`href="${expectedHref}"`);
  });

  test("with loginNextUrl set: Sign in CTA preserves the authorize URL through login", () => {
    // The OAuth-flow entry case (the bug fix): the page is rendered for an
    // `/oauth/authorize?...` GET, the operator isn't signed in, the CTA
    // sends them through `/login?next=<authorize URL>` so post-login they
    // land BACK on the OAuth flow — now authenticated, see the inline
    // approve form, click once, OAuth flow resumes through consent →
    // redirect_uri callback. Without this the SPA approves the client but
    // the calling app (Claude MCP) is never told and the user loops on
    // retry. Caught when Aaron tested via Claude.ai's MCP connector
    // against the Render deploy.
    const authorizeUrl =
      "/oauth/authorize?client_id=client-xyz&redirect_uri=https%3A%2F%2Fapp.example%2Fcb" +
      "&response_type=code&code_challenge=abc&code_challenge_method=S256&state=rt";
    const html = renderApprovePending({ ...COMMON, loginNextUrl: authorizeUrl });
    expect(html).toContain('class="btn btn-primary approve-signin-cta"');
    const expectedHref = `/login?next=${encodeURIComponent(authorizeUrl)}`;
    expect(html).toContain(`href="${expectedHref}"`);
    // Sanity: the legacy SPA approve path is NOT what `next` points at.
    const legacyHref = `/login?next=${encodeURIComponent("/admin/approve-client/client-xyz")}`;
    expect(html).not.toContain(`href="${legacyHref}"`);
    // The shareable deep link (secondary CTA, not Sign-in) still uses
    // the SPA approve path — it's for sharing with another admin who
    // isn't in an OAuth flow.
    expect(html).toContain("https://hub.example.com/admin/approve-client/client-xyz");
  });

  test("renders fully-qualified shareable deep link + Copy button + clipboard JS", () => {
    const html = renderApprovePending(COMMON);
    expect(html).toContain("https://hub.example.com/admin/approve-client/client-xyz");
    expect(html).toContain('id="approve-share-copy"');
    expect(html).toContain('data-link="https://hub.example.com/admin/approve-client/client-xyz"');
    // Inline JS uses navigator.clipboard.writeText with visual feedback.
    expect(html).toContain("navigator.clipboard");
    expect(html).toContain("writeText");
    expect(html).toContain("Copied!");
  });

  test("trims a trailing slash on hubOrigin so the deep link doesn't double-slash", () => {
    const html = renderApprovePending({ ...COMMON, hubOrigin: "https://hub.example.com/" });
    expect(html).toContain("https://hub.example.com/admin/approve-client/client-xyz");
    expect(html).not.toContain("https://hub.example.com//admin/");
  });

  // T-476: walkers who own the hub met "App not yet approved … send this link to your hub admin" on their phone,
  // though signing in approves the app for them. The page leads with signing in; the admin link comes last.
  test("leads with signing in; the admin link is the fallback at the foot", () => {
    const html = renderApprovePending(COMMON);
    const heading = html.indexOf("<h1>Sign in to your hub to continue</h1>");
    const button = html.indexOf('class="btn btn-primary approve-signin-cta"');
    const details = html.indexOf('class="approve-meta"');
    const share = html.indexOf("Not this hub's owner?");
    expect(heading).toBeGreaterThan(-1);
    expect(button).toBeGreaterThan(heading);
    expect(details).toBeGreaterThan(button);
    expect(share).toBeGreaterThan(details);
    expect(html).toContain("<title>Sign in to continue</title>");
    expect(html).not.toContain("App not yet approved");
    expect(html).not.toContain("Sign in as admin");
  });

  test("retired CLI hint does NOT appear in the unauthenticated branch", () => {
    const html = renderApprovePending(COMMON);
    expect(html).not.toContain("parachute auth approve-client");
    expect(html).not.toContain("from a terminal");
  });

  test("escapes hostile client_id into href, data-link, and the visible deep link", () => {
    const html = renderApprovePending({
      ...COMMON,
      clientId: "<img src=x onerror=alert(1)>",
    });
    expect(html).not.toContain("<img src=x");
    // encodeURIComponent in both the href and the deep-link URL produces
    // %3Cimg…; that lives inside escapeHtml-wrapped attribute values.
    expect(html).toContain("%3Cimg");
  });

  test("admin-authenticated branch hides the unauth CTAs and renders the inline approve form", () => {
    const html = renderApprovePending({
      ...COMMON,
      approveForm: {
        csrfToken: CSRF,
        returnTo: "/oauth/authorize?client_id=client-xyz",
        redirectUri: "https://client.example/cb",
      },
    });
    expect(html).toContain('action="/oauth/authorize/approve"');
    // Workstream I, 2026-05-25 — button label "Approve and continue"
    // → "Approve" per design-system.md §5 (Approve is canon; the suffix
    // was verbal noise implying optionality where there is none).
    expect(html).toContain(">Approve</button>");
    expect(html).not.toContain('class="btn btn-primary approve-signin-cta"');
    expect(html).not.toContain("Not this hub's owner?");
    expect(html).not.toContain("Sign in to your hub to continue");
    expect(html).toContain("<h1>App not yet approved</h1>");
    expect(html).not.toContain("parachute auth approve-client");
  });

  test("authed branch renders Deny button + hidden inputs for redirect_uri / state (hub#390)", () => {
    const html = renderApprovePending({
      ...COMMON,
      approveForm: {
        csrfToken: CSRF,
        returnTo: "/oauth/authorize?client_id=client-xyz",
        redirectUri: "https://client.example/cb",
        state: "abc-state",
      },
    });
    // Both buttons present, distinguished by decision value.
    expect(html).toContain('name="decision" value="approve"');
    expect(html).toContain('name="decision" value="deny"');
    expect(html).toContain(">Deny</button>");
    // Hidden inputs carry redirect_uri + state for the deny handler.
    expect(html).toContain('name="redirect_uri" value="https://client.example/cb"');
    expect(html).toContain('name="state" value="abc-state"');
  });

  test("authed branch omits state hidden input when state is undefined (spec-allowed)", () => {
    const html = renderApprovePending({
      ...COMMON,
      approveForm: {
        csrfToken: CSRF,
        returnTo: "/oauth/authorize?client_id=client-xyz",
        redirectUri: "https://client.example/cb",
        // state intentionally absent
      },
    });
    expect(html).toContain('name="redirect_uri" value="https://client.example/cb"');
    expect(html).not.toContain('name="state"');
  });
});

describe("renderApprovePending scope display (wildcard substitution)", () => {
  const COMMON = {
    clientName: "MyApp",
    clientId: "client-xyz",
    redirectUris: ["https://app.example/cb"],
    hubOrigin: "https://hub.example.com",
  };

  test("unnamed vault scopes render with the wildcard form (vault:*:<verb>)", () => {
    // The bug Aaron hit on rc.1: the server-rendered approve-pending page
    // showed raw `vault:read` / `vault:write` rather than the resolved
    // `vault:*:<verb>` form the SPA already used. Both the unauth viewer
    // and the authenticated admin branch get the substituted display so
    // they match the SPA's `/admin/approve-client/<id>` view.
    const html = renderApprovePending({
      ...COMMON,
      requestedScopes: ["vault:read", "vault:write"],
    });
    expect(html).toMatch(/<code class="scope-name">vault:\*:read<\/code>/);
    expect(html).toMatch(/<code class="scope-name">vault:\*:write<\/code>/);
    // Raw unnamed form must NOT appear in the rendered scope-row code
    // blocks any more — that was the bug.
    expect(html).not.toMatch(/<code class="scope-name">vault:read<\/code>/);
    expect(html).not.toMatch(/<code class="scope-name">vault:write<\/code>/);
  });

  test("wildcard explanation surfaces below the scope list when any scope renders with `*`", () => {
    const html = renderApprovePending({
      ...COMMON,
      requestedScopes: ["vault:read"],
    });
    // The `<p class="scope-wildcard-note">…` element is what's conditional;
    // `.scope-wildcard-note` as a CSS class name is always present in the
    // stylesheet, so match the rendered element specifically.
    expect(html).toMatch(/<p class="scope-wildcard-note">/);
    expect(html).toContain("a specific vault is selected during sign-in");
    expect(html).toContain("unbound shape");
  });

  test("wildcard explanation is omitted when no scope renders with `*`", () => {
    // All-non-vault: explanation absent.
    const nonVault = renderApprovePending({
      ...COMMON,
      requestedScopes: ["scribe:transcribe", "channel:send"],
    });
    expect(nonVault).not.toMatch(/<p class="scope-wildcard-note">/);
    expect(nonVault).not.toContain("unbound shape");

    // Already-named vault: explanation absent (vault already specified).
    const named = renderApprovePending({
      ...COMMON,
      requestedScopes: ["vault:work:read"],
    });
    expect(named).not.toMatch(/<p class="scope-wildcard-note">/);
    expect(named).not.toContain("unbound shape");

    // Empty scopes: explanation absent (no scope rows at all).
    const empty = renderApprovePending({ ...COMMON, requestedScopes: [] });
    expect(empty).not.toMatch(/<p class="scope-wildcard-note">/);
  });

  test("already-named vault scopes still render as-is (no double substitution)", () => {
    const html = renderApprovePending({
      ...COMMON,
      requestedScopes: ["vault:work:read"],
    });
    expect(html).toMatch(/<code class="scope-name">vault:work:read<\/code>/);
    // Pre-existing named scopes don't get mangled by the wildcard substitution.
    expect(html).not.toMatch(/vault:\*:work/);
  });

  test("mixed scopes render the wildcard explanation when ANY scope is unnamed-vault", () => {
    const html = renderApprovePending({
      ...COMMON,
      requestedScopes: ["scribe:transcribe", "vault:read"],
    });
    expect(html).toMatch(/<code class="scope-name">scribe:transcribe<\/code>/);
    expect(html).toMatch(/<code class="scope-name">vault:\*:read<\/code>/);
    expect(html).toMatch(/<p class="scope-wildcard-note">/);
  });

  test("authenticated admin branch also gets the wildcard substitution + explanation", () => {
    // Both branches of the page render through the same scope-display path
    // — the inline-form admin viewer sees the same resolved scopes as the
    // unauth viewer with the sign-in CTA.
    const html = renderApprovePending({
      ...COMMON,
      requestedScopes: ["vault:read", "vault:write"],
      approveForm: {
        csrfToken: CSRF,
        returnTo: "/oauth/authorize?client_id=client-xyz",
        redirectUri: "https://client.example/cb",
      },
    });
    expect(html).toContain('action="/oauth/authorize/approve"');
    expect(html).toMatch(/<code class="scope-name">vault:\*:read<\/code>/);
    expect(html).toMatch(/<code class="scope-name">vault:\*:write<\/code>/);
    expect(html).toMatch(/<p class="scope-wildcard-note">/);
  });
});

describe("CSS / styling guarantees", () => {
  test("does not load fonts from a third-party CDN (privacy)", () => {
    const html = renderLogin({ params: PARAMS, csrfToken: CSRF });
    expect(html).not.toContain("fonts.googleapis.com");
    expect(html).not.toContain("fonts.gstatic.com");
  });

  test("sets referrer policy to no-referrer", () => {
    expect(renderLogin({ params: PARAMS, csrfToken: CSRF })).toContain(
      'name="referrer" content="no-referrer"',
    );
  });

  test("declares mobile-friendly viewport", () => {
    expect(renderLogin({ params: PARAMS, csrfToken: CSRF })).toContain(
      'name="viewport" content="width=device-width, initial-scale=1"',
    );
  });
});

describe("NEW-5 + NEW-7: ungrantable scopes, WCAG AA contrast, plain words, and mobile fold", () => {
  function relativeLuminance(hex: string): number {
    const n = Number.parseInt(hex.slice(1), 16);
    const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
  }

  function contrastRatio(a: string, b: string): number {
    const la = relativeLuminance(a);
    const lb = relativeLuminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  test("renderConsent hides ungrantable write checkbox, disables Approve, and shows calm explanation", () => {
    const html = renderConsent({
      params: { ...PARAMS, scope: "vault:handbook:write" },
      csrfToken: CSRF,
      clientId: "c",
      clientName: "Notes App",
      scopes: ["vault:handbook:write"],
      ungrantableScopes: {
        "vault:handbook:write":
          "You have read-only access to handbook, so you can't grant write access here.",
      },
    });
    expect(html).not.toMatch(/name="granted_scope"[^>]*value="vault:handbook:write"/);
    expect(html).toContain("You have read-only access to handbook, so you can&#39;t grant write access here.");
    expect(html).toContain('value="yes" class="btn btn-primary" disabled');
  });

  test("renderConsent keeps Approve enabled when at least one requested scope is grantable", () => {
    const html = renderConsent({
      params: { ...PARAMS, scope: "vault:handbook:read vault:handbook:write" },
      csrfToken: CSRF,
      clientId: "c",
      clientName: "Notes App",
      scopes: ["vault:handbook:read", "vault:handbook:write"],
      ungrantableScopes: {
        "vault:handbook:write":
          "You have read-only access to handbook, so you can't grant write access here.",
      },
    });
    expect(html).toContain('<input type="checkbox" name="granted_scope" value="vault:handbook:read" checked />');
    expect(html).not.toMatch(/name="granted_scope"[^>]*value="vault:handbook:write"/);
    expect(html).not.toContain('value="yes" class="btn btn-primary" disabled');
  });

  test("renderConsent tucks client_id into collapsed technical details below Approve/Deny, not in card-header", () => {
    const html = renderConsent({
      params: { ...PARAMS, scope: "vault:work:read" },
      csrfToken: CSRF,
      clientId: "client-uuid-999",
      clientName: "Notes App",
      scopes: ["vault:work:read"],
    });
    const header = html.slice(html.indexOf('class="card-header"'), html.indexOf('class="auth-form consent-form"'));
    expect(header).not.toContain("client-uuid-999");
    expect(header).not.toContain("client_id");
    // Still available in a collapsed <details> disclosure after the primary buttons.
    const buttonsAt = html.indexOf('class="button-row"');
    const detailsAt = html.indexOf('<details class="technical-details"');
    expect(detailsAt).toBeGreaterThan(buttonsAt);
    expect(html.slice(detailsAt)).toContain("client-uuid-999");
    expect(html.slice(detailsAt)).not.toMatch(/<details class="technical-details"[^>]*\bopen\b/);
  });

  test("renderConsent replaces raw account:vaults WRITE header with plain-English wording", () => {
    const html = renderConsent({
      params: { ...PARAMS, scope: "account:vaults" },
      csrfToken: CSRF,
      clientId: "c",
      clientName: "Notes App",
      scopes: ["account:vaults"],
      vaultLevels: [{ vault: "handbook", max: "read" }],
    });
    const scopesSection = html.slice(
      html.indexOf('<section class="scopes"'),
      html.indexOf("</section>", html.indexOf('<section class="scopes"')),
    );
    expect(scopesSection).not.toContain('<code class="scope-name">account:vaults</code>');
    expect(scopesSection).not.toContain('class="badge badge-write"');
    expect(scopesSection).toContain("Access to your vaults");
  });

  test("renderApprovePending replaces raw client_id / redirect_uris labels with plain rows + collapsed technical details", () => {
    const html = renderApprovePending({
      clientName: "Notes App",
      clientId: "client-uuid-abc",
      redirectUris: ["https://notes.example/oauth/callback"],
      requestedScopes: ["vault:work:read"],
      hubOrigin: "https://hub.example",
    });
    const metaStart = html.indexOf('<section class="approve-meta"');
    const detailsStart = html.indexOf('<details class="technical-details', metaStart);
    expect(detailsStart).toBeGreaterThan(metaStart);
    const visibleMeta = html.slice(metaStart, detailsStart);
    expect(visibleMeta).toContain("Notes App");
    expect(visibleMeta).toContain("https://notes.example");
    expect(visibleMeta).not.toContain("client_id");
    expect(visibleMeta).not.toContain("redirect_uris");
    expect(visibleMeta).not.toContain("client-uuid-abc");
    const technicalMeta = html.slice(detailsStart, html.indexOf("</details>", detailsStart));
    expect(technicalMeta).toContain("client-uuid-abc");
    expect(technicalMeta).toContain("https://notes.example/oauth/callback");
  });

  test("muted and dim text colors in oauth-ui styles meet WCAG AA (>= 4.5:1) on light surfaces and control borders >= 3:1", () => {
    const html = renderConsent({
      params: PARAMS,
      csrfToken: CSRF,
      clientId: "c",
      clientName: "App",
      scopes: ["vault:work:read"],
    });
    const style = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
    // The pre-fix low-contrast dim color (#9a9690 = 2.59:1 on #f3f0ea, 2.94:1 on #ffffff) must be gone.
    expect(style.toLowerCase()).not.toContain("#9a9690");

    // Extract colors used for muted/dim text selectors in the light stylesheet (before dark media query).
    const lightCss = style.slice(0, style.indexOf("@media (prefers-color-scheme: dark)"));
    const colorOf = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = lightCss.match(new RegExp(`${escaped}\\s*\\{[^}]*?\\bcolor:\\s*(#[0-9a-f]{6})`, "i"));
      if (!m?.[1]) throw new Error(`missing color for ${selector}`);
      return m[1].toLowerCase();
    };
    const borderOf = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = lightCss.match(new RegExp(`${escaped}\\s*\\{[^}]*?\\bborder(?:-color)?:\\s*(?:1px solid )?(#[0-9a-f]{6})`, "i"));
      if (!m?.[1]) throw new Error(`missing border color for ${selector}`);
      return m[1].toLowerCase();
    };

    const surfaces = ["#ffffff", "#faf8f4", "#f3f0ea"];
    for (const sel of [
      ".subtitle",
      ".field-label",
      ".scopes-title",
      ".scope-label",
      ".scope-vendor-note",
      ".client-return-note",
      ".approve-meta-label",
      ".vault-locked-note",
      ".scope-pending-note",
    ]) {
      const fg = colorOf(sel);
      for (const bg of surfaces) {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(4.5);
      }
    }

    // Interactive form control borders must meet WCAG AA non-text contrast (>= 3:1).
    for (const sel of ["input[type=text], input[type=password]", ".btn-secondary"]) {
      const border = borderOf(sel);
      expect(contrastRatio(border, "#ffffff")).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(border, "#faf8f4")).toBeGreaterThanOrEqual(3.0);
    }
  });
});
