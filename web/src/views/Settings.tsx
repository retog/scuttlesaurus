/**
 * Settings: the node's configuration and relay list for its owner (signed in
 * with the owner's key), including hosted discussions and the community
 * (docs/SITES.md, 2.16 "In the web client"), for everybody signed in their
 * private messages (docs/MESSAGES.md), and for everybody the appearance and
 * the identity in this browser.
 *
 * @module
 */
import {
  Copy,
  EyeOff,
  KeyRound,
  LogIn,
  LogOut,
  Settings as SettingsIcon,
} from "lucide-preact";
import { useState } from "preact/hooks";
import { AuthorName } from "../components/AuthorName.tsx";
import { Avatar } from "../components/Avatar.tsx";
import { Button } from "../components/Button.tsx";
import { CopyField } from "../components/CopyField.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ConnectionDetails, copyText } from "../components/LoginDialog.tsx";
import { CommunitySettings } from "../components/CommunitySettings.tsx";
import { DiscussionSettings } from "../components/DiscussionSettings.tsx";
import { MessageSettings } from "../components/MessageSettings.tsx";
import { NodeSettingsForm } from "../components/NodeSettingsForm.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { RelayListEditor } from "../components/RelayListEditor.tsx";
import { Skeleton } from "../components/Spinner.tsx";
import { getConfig } from "../lib/api.ts";
import { useAsync, useDocumentTitle } from "../lib/hooks.ts";
import {
  canSign as signable,
  forgetStoredKey,
  logout,
  revealSecretKey,
  session,
} from "../lib/session.ts";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { remoteInfo, signerState } from "../lib/remote_signer.ts";
import { BASE } from "../lib/base_path.ts";
import { isOwner, ownerPubkey, status } from "../lib/node.ts";
import { displayNameOf, useProfile } from "../lib/profiles.ts";
import { toNpub } from "../lib/nostr.ts";
import { followSystem, setTheme, themeChoice } from "../lib/theme.ts";
import { openLogin } from "../lib/ui.ts";

/** The Settings view. */
export default function SettingsView() {
  useDocumentTitle("Settings");
  return (
    <div class="page settings">
      <PageHeader
        title="Settings"
        subtitle="The node's configuration, and how you appear in this browser."
      />
      <NodeSection />
      <RelaySection />
      <MessagesSection />
      <AppearanceSection />
      <IdentitySection />
    </div>
  );
}

/** The node's own settings: a form for the owner, an explanation otherwise. */
function NodeSection() {
  const owner = ownerPubkey.value;
  if (isOwner.value && signable.value) return <OwnerSettings />;

  return (
    <section class="card settings-card" aria-labelledby="settings-node">
      <h2 id="settings-node" class="settings-card__title">Node</h2>
      <SiteNote />
      <p>Only the owner of this node can change its settings.</p>
      {owner
        ? (
          <p class="muted">
            Owner: <AuthorName pubkey={owner} showHops={false} />
          </p>
        )
        : <p class="muted">This node has no owner yet.</p>}
      {session.value && !isOwner.value && (
        <p class="muted">
          You are signed in as{" "}
          <AuthorName pubkey={session.value.pubkey} showHops={false} />, which
          is not the owner.
        </p>
      )}
      {isOwner.value && !signable.value && (
        <p class="muted">
          You are the owner, but this browser holds only your public key. Sign
          in with your key to change the settings.
        </p>
      )}
      {(!session.value || !signable.value) && (
        <div class="row">
          <Button
            variant="secondary"
            icon={<LogIn size={18} />}
            onClick={openLogin}
          >
            Sign in as the owner
          </Button>
        </div>
      )}
    </section>
  );
}

/**
 * The owner's relay list (NIP-65). The replicator fetches the owner's history
 * from its write relays, so it is edited next to the node's settings.
 */
function RelaySection() {
  const current = session.value;
  if (!current || !isOwner.value || !signable.value) return null;
  return <RelayListEditor pubkey={current.pubkey} />;
}

/**
 * Private messages: the mailbox at this node and the list of relays for
 * private messages (NIP-17), for anybody signed in with a key.
 */
function MessagesSection() {
  const current = session.value;
  if (!current || !signable.value) return null;
  // Hidden on an older node, whose status has no `messages`.
  if (status.value && status.value.messages?.enabled !== true) return null;
  return <MessageSettings key={current.pubkey} pubkey={current.pubkey} />;
}

/** Loads the configuration and shows the form, with its own loading state. */
function OwnerSettings() {
  const pubkey = session.value?.pubkey;
  const config = useAsync(() => getConfig(), [pubkey]);

  if (!config.data && config.loading) {
    return (
      <section class="card settings-card" aria-busy="true">
        <Skeleton count={5} />
      </section>
    );
  }
  if (!config.data) {
    return (
      <section class="card settings-card">
        <EmptyState
          title="The settings could not be loaded"
          icon={<SettingsIcon size={36} />}
          tone="error"
          action={
            <Button variant="secondary" onClick={config.reload}>
              Try again
            </Button>
          }
        >
          {config.error?.message ?? "The node did not answer."}
        </EmptyState>
      </section>
    );
  }
  return (
    <>
      <section class="card settings-card" aria-labelledby="settings-node">
        <h2 id="settings-node" class="settings-card__title">Node</h2>
        <p class="muted">
          Changes apply at once and are saved in the node's configuration file.
          Settings set by the environment are locked; the node's owner can see
          them here but not change them.
        </p>
        <SiteNote />
        <NodeSettingsForm config={config.data} />
      </section>
      <DiscussionSettings config={config.data} />
      <CommunitySettings config={config.data} />
    </>
  );
}

/** Says that the node serves a website, which the client sits next to. */
function SiteNote() {
  if (!status.value?.site) return null;
  const origin = globalThis.location.origin;
  return (
    <p class="settings-site" data-testid="site-note">
      This node serves a website at{" "}
      <a href={`${origin}/`} class="mono">{origin}/</a>; this app is at{" "}
      <span class="mono">{origin + BASE}</span>.
    </p>
  );
}

/** Light, dark, or following the system. */
function AppearanceSection() {
  const choice = themeChoice.value ?? "system";
  const options = [
    { value: "system", label: "System" },
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" },
  ] as const;
  return (
    <section class="card settings-card" aria-labelledby="settings-appearance">
      <h2 id="settings-appearance" class="settings-card__title">Appearance</h2>
      <div class="segmented" role="radiogroup" aria-label="Theme">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            class="segmented__option"
            aria-checked={choice === option.value}
            tabIndex={choice === option.value ? 0 : -1}
            onClick={() => {
              if (option.value === "system") followSystem();
              else setTheme(option.value);
            }}
          >
            {option.label}
          </button>
        ))}
      </div>
      <p class="muted">
        {choice === "system"
          ? "Follows the light or dark setting of your device."
          : "Stays as you chose it, on this browser."}
      </p>
    </section>
  );
}

/** How you are signed in here, your public key, and signing out. */
function IdentitySection() {
  const current = session.value;
  if (!current) {
    return (
      <section class="card settings-card" aria-labelledby="settings-identity">
        <h2 id="settings-identity" class="settings-card__title">Identity</h2>
        <p>You are not signed in.</p>
        <p class="muted">
          Browsing needs no sign-in. Signing in lets you post, and lets the
          owner change the node's settings.
        </p>
        <div class="row">
          <Button
            variant="primary"
            icon={<LogIn size={18} />}
            onClick={openLogin}
          >
            Sign in
          </Button>
        </div>
      </section>
    );
  }
  return <SignedIn pubkey={current.pubkey} mode={current.mode} />;
}

const SIGNER_STATE_TEXT = {
  idle: "not contacted yet",
  connecting: "connecting…",
  ready: "answering",
  unreachable: "not answering; signing will try again",
} as const;

/** The relay and state of a signer app connection (NIP-46). */
function SignerDetails() {
  const info = remoteInfo.value;
  if (!info) return null;
  return (
    <>
      <dl class="settings-signer">
        <dt>Way of signing</dt>
        <dd>signer app (NIP-46 Nostr Connect)</dd>
        <dt>Relay</dt>
        <dd class="mono" data-testid="signer-relay">
          {info.relays.join(", ")}
        </dd>
        <dt>Signer</dt>
        <dd>{SIGNER_STATE_TEXT[signerState.value]}</dd>
      </dl>
      <ConnectionDetails />
    </>
  );
}

function SignedIn({ pubkey, mode }: { pubkey: string; mode: string }) {
  const profile = useProfile(pubkey);
  const [nsec, setNsec] = useState<string>();
  const npub = toNpub(pubkey);
  const how = mode === "extension"
    ? "You sign with a browser extension. The key stays in the extension."
    : mode === "remote"
    ? "You sign with a signer app. Your key stays in the app; this browser only holds a connection key."
    : mode === "local"
    ? "You sign with a key kept in this browser. Anyone with access to this browser can use it."
    : "You are looking around with a public key. You cannot sign or post as this identity.";
  return (
    <section class="card settings-card" aria-labelledby="settings-identity">
      <h2 id="settings-identity" class="settings-card__title">Identity</h2>
      <div class="settings-identity">
        <Avatar pubkey={pubkey} size={48} />
        <div>
          <p class="settings-identity__name">
            {displayNameOf(profile, pubkey)}
          </p>
          <p class="muted">{how}</p>
        </div>
      </div>
      <CopyField
        label="Public key (npub)"
        value={npub}
        hint="Share it so that people can find and follow you."
      />
      {mode === "remote" && <SignerDetails />}
      {mode === "local" && !nsec && (
        <div class="settings-reveal">
          <p class="muted">
            Your secret key lets anybody post as you. Reveal it only to copy it
            somewhere safe.
          </p>
          <Button
            variant="secondary"
            icon={<KeyRound size={16} />}
            onClick={() => setNsec(revealSecretKey())}
          >
            Reveal secret key
          </Button>
        </div>
      )}
      {nsec && (
        <div class="settings-reveal">
          <p class="form-error" role="note">
            Anyone who sees this key can post as you. Do not share it or paste
            it anywhere else.
          </p>
          <code class="login__secret" data-testid="nsec">{nsec}</code>
          <div class="row">
            <Button
              icon={<Copy size={16} />}
              onClick={() => copyText(nsec, "Secret key")}
            >
              Copy secret key
            </Button>
            <Button
              variant="ghost"
              icon={<EyeOff size={16} />}
              onClick={() =>
                setNsec(undefined)}
            >
              Hide
            </Button>
          </div>
        </div>
      )}
      <div class="row">
        <Button
          variant="secondary"
          icon={<LogOut size={18} />}
          onClick={() =>
            logout()}
        >
          Sign out
        </Button>
        {mode === "local" && (
          <ConfirmButton
            label="Forget this key"
            question="Delete the key from this browser? Unless you saved it elsewhere, this identity is lost."
            onConfirm={() => forgetStoredKey()}
          />
        )}
      </div>
      {mode === "local" && (
        <p class="muted">
          Signing out keeps the key in this browser, so that you can sign in
          with it again. Forget it to delete it from this browser.
        </p>
      )}
    </section>
  );
}
