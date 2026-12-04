import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { SecretInput } from "~/components/settings/SecretInput";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";

import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { cortexConfigure, cortexDisconnect, cortexStatus } from "./cortexState";

const CORTEX_URL_PLACEHOLDER = "https://cortex.example.ts.net:8443";

// Fork: connection for apps/server/src/fork/cortex/CortexConnector.ts. Secrets stay on the server.
export function TandemCortexSettings(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const status = useEnvironmentQuery(
    cortexStatus({ environmentId: props.environmentId, input: {} }),
  );
  const configure = useAtomCommand(cortexConfigure);
  const disconnect = useAtomCommand(cortexDisconnect);
  const canConfigure = useAtomValue(cortexConfigure.permissionAtom(props.environmentId));
  const canDisconnect = useAtomValue(cortexDisconnect.permissionAtom(props.environmentId));
  const [url, setUrl] = useState("");
  const [anonKey, setAnonKey] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const current = status.data;
  const ready =
    url.trim() !== "" && anonKey.trim() !== "" && email.trim() !== "" && password !== "";

  const connect = async () => {
    setBusy(true);
    const result = await configure({
      environmentId: props.environmentId,
      input: { url: url.trim(), anonKey: anonKey.trim(), email: email.trim(), password },
    });
    setBusy(false);
    if (result._tag === "Success") setPassword("");
    status.refresh();
  };

  const signOut = async () => {
    setBusy(true);
    await disconnect({ environmentId: props.environmentId, input: {} });
    setBusy(false);
    status.refresh();
  };

  let title = gt("Not connected");
  if (current?.connected) title = gt("Connected");
  else if (current?.configured) title = gt("Not signed in");
  const details = current?.configured
    ? [
        current.url,
        current.email,
        gt("{count, plural, =1 {1 synced project} other {{count} synced projects}}", {
          count: current.syncedProjectCount,
        }),
        current.lastError,
      ]
        .filter(Boolean)
        .join(" · ")
    : gt(
        "Turns notes you send from Cortex into board cards here, and lets cards carry Cortex notes into their first turn.",
      );

  return (
    <SettingsSection id="cortex" title={gt("Cortex")}>
      <SettingsRow
        title={title}
        description={status.error ?? details}
        control={
          current?.configured ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!canDisconnect || busy}
              onClick={() => void signOut()}
            >
              {gt("Disconnect")}
            </Button>
          ) : null
        }
      />
      {current?.connected ? null : (
        <SettingsRow
          title={gt("Connect")}
          description={gt(
            "Signs in once; the password is not stored. The session stays on this environment.",
          )}
        >
          <form
            className="grid gap-2 pt-2 sm:grid-cols-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (ready) void connect();
            }}
          >
            <Input
              size="sm"
              aria-label={gt("Cortex server URL")}
              placeholder={CORTEX_URL_PLACEHOLDER}
              autoCapitalize="none"
              spellCheck={false}
              value={url}
              disabled={!canConfigure}
              onChange={(event) => setUrl(event.target.value)}
            />
            <SecretInput
              size="sm"
              aria-label={gt("Anon key")}
              placeholder={gt("Anon key")}
              value={anonKey}
              disabled={!canConfigure}
              onChange={(event) => setAnonKey(event.target.value)}
            />
            <Input
              size="sm"
              type="email"
              aria-label={gt("Email")}
              placeholder={gt("Email")}
              autoComplete="username"
              value={email}
              disabled={!canConfigure}
              onChange={(event) => setEmail(event.target.value)}
            />
            <SecretInput
              size="sm"
              aria-label={gt("Password")}
              placeholder={gt("Password")}
              value={password}
              disabled={!canConfigure}
              onChange={(event) => setPassword(event.target.value)}
            />
            <Button
              type="submit"
              size="xs"
              className="justify-self-start"
              disabled={!canConfigure || !ready || busy}
            >
              {busy ? gt("Connecting…") : gt("Connect")}
            </Button>
          </form>
        </SettingsRow>
      )}
    </SettingsSection>
  );
}
