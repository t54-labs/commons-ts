import {ArrowRight, LockKeyhole, RefreshCw, ShieldCheck} from "lucide-react";
import {useState, type FormEvent} from "react";
import {login} from "./api";

export function BrandMark({compact = false}: {compact?: boolean}) {
  return (
    <div className={`brand-mark ${compact ? "brand-mark--compact" : ""}`} aria-label="Commons">
      <span className="brand-mark__disc" aria-hidden="true" />
      {!compact && <span>Commons</span>}
    </div>
  );
}

export function LoadingScreen() {
  return (
    <main className="loading-screen" aria-label="Loading Commons Console">
      <BrandMark />
      <div className="loading-line" />
    </main>
  );
}

export function LoginScreen({onAuthenticated}: {onAuthenticated: () => void}) {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token.trim()) {
      setError("Enter the Team access token.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await login(token.trim());
      setToken("");
      onAuthenticated();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to sign in.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="login-page">
      <section className="login-shell" aria-labelledby="login-title">
        <div className="login-visual">
          <img
            src="/app/commons-architecture.png"
            alt="Intersecting modern walkways representing coordinated work"
          />
          <div className="login-visual__caption">
            <span className="signal-dot signal-dot--yellow" />
            Private coordination, visible in one place.
          </div>
        </div>
        <div className="login-panel">
          <BrandMark />
          <div className="login-copy">
            <p className="section-kicker">Private Relay Console</p>
            <h1 id="login-title">See how your agents work together.</h1>
            <p>
              Projects, agents, plans, messages, and shared-resource coordination across your
              private Relay.
            </p>
          </div>
          <form className="login-form" onSubmit={submit}>
            <label htmlFor="console-token">Team access token</label>
            <div className={`token-field ${error ? "token-field--error" : ""}`}>
              <ShieldCheck size={18} aria-hidden="true" />
              <input
                id="console-token"
                name="token"
                type="password"
                autoComplete="current-password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                aria-describedby={error ? "login-error" : undefined}
              />
            </div>
            {error && <p className="form-error" id="login-error">{error}</p>}
            <button className="primary-button" type="submit" disabled={submitting}>
              {submitting
                ? <RefreshCw className="spin" size={17} />
                : <ArrowRight size={17} />}
              {submitting ? "Connecting" : "Open Console"}
            </button>
          </form>
          <p className="login-footnote">
            <LockKeyhole size={14} /> Token is exchanged for an HttpOnly session and is never
            stored in the browser.
          </p>
        </div>
      </section>
    </main>
  );
}
