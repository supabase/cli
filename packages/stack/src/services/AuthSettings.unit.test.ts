import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { Creation, makeSpec } from "./Auth.ts";
import { Settings, settingsEnvironment } from "./AuthSettings.ts";
import { selection } from "../../tests/pins.ts";

describe("Auth settings environment", () => {
  it("derives public Auth defaults from configured external URLs", () => {
    const creation = Schema.decodeSync(Creation)({
      service: "auth",
      pin: selection.auth,
      config: {
        databaseUrl: "postgresql://localhost/postgres",
        apiExternalUrl: "https://api.example",
        authExternalUrl: "https://login.example/auth/v1/",
      },
    });
    const env = Effect.runSync(makeSpec().env(creation, new Map(), false));

    expect(env.API_EXTERNAL_URL).toBe("https://login.example/auth/v1/");
    expect(env.GOTRUE_JWT_ISSUER).toBe("https://login.example/auth/v1/");
    expect(env.GOTRUE_MAILER_URLPATHS_INVITE).toBe("https://login.example/auth/v1/verify");
    expect(env.GOTRUE_JWT_VALIDMETHODS).toBe("HS256,RS256,ES256,ES384,ES512");
    expect(env.GOTRUE_JWT_VALID_METHODS).toBe("HS256,RS256,ES256,ES384,ES512");
    expect(env).not.toHaveProperty("GOTRUE_MAILER_TEMPLATE_RELOADING_ENABLED");
  });

  it("points Auth at each template on the API runtime address beside its subject", () => {
    const creation = Schema.decodeSync(Creation)({
      service: "auth",
      pin: selection.auth,
      config: {
        databaseUrl: "postgresql://localhost/postgres",
        templateBaseUrl: "http://host.supabase.internal:54321",
        templateToken: "token",
        templates: [
          { id: "invite", path: "/project/invite.html", root: "/project" },
          { id: "password_changed_notification", path: "/project/changed", root: "/project" },
        ],
        settings: {
          email: {
            enable_signup: true,
            double_confirm_changes: true,
            enable_confirmations: false,
            secure_password_change: false,
            max_frequency: "1m0s",
            otp_length: 6,
            otp_expiry: 3600,
            template: { invite: { subject: "Join us" } },
            notification: { password_changed: { enabled: true, subject: "Changed" } },
          },
        },
      },
    });
    const env = Effect.runSync(makeSpec().env(creation, new Map(), true));

    expect(env).toMatchObject({
      GOTRUE_MAILER_TEMPLATE_RELOADING_ENABLED: "true",
      GOTRUE_MAILER_TEMPLATES_INVITE:
        "http://host.supabase.internal:54321/email/invite?token=token",
      GOTRUE_MAILER_TEMPLATES_PASSWORD_CHANGED_NOTIFICATION:
        "http://host.supabase.internal:54321/email/password_changed_notification?token=token",
      GOTRUE_MAILER_SUBJECTS_INVITE: "Join us",
      GOTRUE_MAILER_SUBJECTS_PASSWORD_CHANGED_NOTIFICATION: "Changed",
    });
  });

  it("refuses to launch Auth with templates and no address or token", () => {
    const run = (config: Record<string, unknown>) => {
      const creation = Schema.decodeSync(Creation)({
        service: "auth",
        pin: selection.auth,
        config: {
          databaseUrl: "postgresql://localhost/postgres",
          templates: [{ id: "invite", path: "/project/invite.html", root: "/project" }],
          ...config,
        },
      });
      return () => Effect.runSync(makeSpec().env(creation, new Map(), false));
    };

    expect(run({ templateToken: "token" })).toThrow("templateBaseUrl");
    expect(run({ templateBaseUrl: "http://127.0.0.1:54321" })).toThrow("templateToken");
  });

  it("uses the default email rate limit without SMTP and configured limit with custom SMTP", () => {
    const run = (config: Record<string, unknown>) => {
      const creation = Schema.decodeSync(Creation)({
        service: "auth",
        pin: selection.auth,
        config: { databaseUrl: "postgresql://localhost/postgres", ...config },
      });
      return Effect.runSync(makeSpec().env(creation, new Map(), false));
    };

    const defaults = run({ settings: { rateLimit: { email_sent: 17 } } });
    const localMail = run({
      smtpUrl: "smtp://mailpit:1025",
      settings: { rateLimit: { email_sent: 17 } },
    });
    const customMail = run({
      smtp: {
        host: "smtp.example.test",
        port: 587,
        user: "user",
        pass: "pass",
        adminEmail: "admin@example.test",
      },
      settings: { rateLimit: { email_sent: 17 } },
    });

    expect(defaults.GOTRUE_RATE_LIMIT_EMAIL_SENT).toBe("360000");
    expect(localMail.GOTRUE_RATE_LIMIT_EMAIL_SENT).toBe("360000");
    expect(customMail.GOTRUE_RATE_LIMIT_EMAIL_SENT).toBe("17");
  });

  it("uses auth URLs for verify and provider callbacks and forwards passkey settings", () => {
    const settings = Schema.decodeSync(Settings)({
      jwtIssuer: "https://issuer.example",
      passkeyEnabled: true,
      webauthn: {
        rpId: "example.test",
        rpDisplayName: "Example",
        rpOrigins: ["https://example.test", "https://app.example.test"],
      },
      external: {
        custom: {
          enabled: false,
          client_id: "client",
          url: "",
          redirect_uri: "",
          skip_nonce_check: false,
          email_optional: false,
        },
      },
      email: {
        enable_signup: true,
        double_confirm_changes: true,
        enable_confirmations: true,
        secure_password_change: false,
        max_frequency: "1m",
        otp_length: 6,
        otp_expiry: 3600,
        template: {},
        notification: {
          password_changed: { enabled: false, subject: "disabled" },
          email_changed: { enabled: true, subject: "changed" },
        },
      },
    });

    const env = settingsEnvironment(settings, "https://issuer.example");

    expect(env["GOTRUE_EXTERNAL_CUSTOM_REDIRECT_URI"]).toBe("https://issuer.example/callback");
    expect(env["GOTRUE_EXTERNAL_CUSTOM_SECRET"]).toBe("");
    expect(env["GOTRUE_PASSKEY_ENABLED"]).toBe("true");
    expect(env["GOTRUE_SECURITY_UPDATE_PASSWORD_REQUIRE_CURRENT_PASSWORD"]).toBe("false");
    expect(env["GOTRUE_WEBAUTHN_RP_ORIGINS"]).toBe("https://example.test,https://app.example.test");
    expect(env["GOTRUE_MAILER_NOTIFICATIONS_EMAIL_CHANGED_ENABLED"]).toBe("true");
    expect(env["GOTRUE_MAILER_SUBJECTS_EMAIL_CHANGED_NOTIFICATION"]).toBe("changed");
    expect(env["GOTRUE_MAILER_NOTIFICATIONS_PASSWORD_CHANGED_ENABLED"]).toBeUndefined();
    expect(env["GOTRUE_MAILER_SUBJECTS_PASSWORD_CHANGED_NOTIFICATION"]).toBeUndefined();
  });

  it("forwards MFA recovery codes, off for stacks saved before the key existed", () => {
    const factor = { enroll_enabled: false, verify_enabled: false };
    const mfa = {
      totp: factor,
      web_authn: factor,
      phone: {
        ...factor,
        otp_length: 6,
        template: "Your code is {{ .Code }}",
        max_frequency: "5s",
      },
      max_enrolled_factors: 10,
    };
    const env = (recovery_codes?: typeof factor) =>
      settingsEnvironment(
        Schema.decodeSync(Settings)({ mfa: recovery_codes ? { ...mfa, recovery_codes } : mfa }),
        "https://issuer.example",
      );

    expect(env()).toMatchObject({
      GOTRUE_MFA_RECOVERY_CODES_ENROLL_ENABLED: "false",
      GOTRUE_MFA_RECOVERY_CODES_VERIFY_ENABLED: "false",
    });
    for (const recovery_codes of [
      { enroll_enabled: true, verify_enabled: false },
      { enroll_enabled: false, verify_enabled: true },
      { enroll_enabled: true, verify_enabled: true },
    ]) {
      expect(env(recovery_codes)).toMatchObject({
        GOTRUE_MFA_RECOVERY_CODES_ENROLL_ENABLED: String(recovery_codes.enroll_enabled),
        GOTRUE_MFA_RECOVERY_CODES_VERIFY_ENABLED: String(recovery_codes.verify_enabled),
      });
    }
  });

  it("omits zero session limits and forwards every other value", () => {
    const env = (sessions: { timebox: string; inactivity_timeout: string }) =>
      settingsEnvironment(Schema.decodeSync(Settings)({ sessions }), "https://issuer.example");

    const unlimited = env({ timebox: "0s", inactivity_timeout: "0h0m0s" });
    const limited = env({ timebox: "24h", inactivity_timeout: "8h" });
    const invalid = env({ timebox: "never", inactivity_timeout: "-1h" });

    expect(unlimited["GOTRUE_SESSIONS_TIMEBOX"]).toBeUndefined();
    expect(unlimited["GOTRUE_SESSIONS_INACTIVITY_TIMEOUT"]).toBeUndefined();
    expect(limited["GOTRUE_SESSIONS_TIMEBOX"]).toBe("24h");
    expect(limited["GOTRUE_SESSIONS_INACTIVITY_TIMEOUT"]).toBe("8h");
    expect(invalid["GOTRUE_SESSIONS_TIMEBOX"]).toBe("never");
    expect(invalid["GOTRUE_SESSIONS_INACTIVITY_TIMEOUT"]).toBe("-1h");
  });
});
