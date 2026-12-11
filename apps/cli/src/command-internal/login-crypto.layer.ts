import { Buffer } from "node:buffer";
import { createDecipheriv, createECDH, randomUUID, type ECDH } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { Clock, Effect, Layer } from "effect";

import { LoginCrypto, type LoginEncryptedPayload } from "../commands/login/login-crypto.service.ts";
import { LoginCryptoError, LoginDecryptError } from "../commands/login/login.errors.ts";

const DECRYPTION_ERROR_MSG = "cannot decrypt access token";

export const loginCryptoLayer = Layer.sync(LoginCrypto, () =>
  LoginCrypto.of({
    generateKeyPair: Effect.try({
      try: () => {
        const ecdh = createECDH("prime256v1");
        ecdh.generateKeys();
        return {
          ecdh,
          publicKeyHex: ecdh.getPublicKey("hex", "uncompressed"),
          privateKeyHex: ecdh.getPrivateKey("hex"),
        };
      },
      catch: (cause) =>
        new LoginCryptoError({ message: `cannot generate crypto keys: ${String(cause)}` }),
    }),
    restoreKeyPair: (privateKeyHex: string) =>
      Effect.try({
        try: () => {
          const ecdh = createECDH("prime256v1");
          ecdh.setPrivateKey(privateKeyHex, "hex");
          return ecdh;
        },
        catch: (cause) =>
          new LoginCryptoError({ message: `cannot restore crypto keys: ${String(cause)}` }),
      }),
    generateSessionId: Effect.sync(() => randomUUID()),
    defaultTokenName: Effect.map(Clock.currentTimeMillis, (millis) => {
      const ts = Math.floor(millis / 1000);
      try {
        const user = userInfo().username;
        const host = hostname();
        if (user && host) return `cli_${user}@${host}_${ts}`;
      } catch {
        /* fall through to the fallback name */
      }
      return `cli_${ts}`;
    }),
    decryptToken: (ecdh: ECDH, payload: LoginEncryptedPayload) =>
      Effect.try({
        try: () => {
          const sharedSecret = ecdh.computeSecret(Buffer.from(payload.publicKey, "hex"));
          // The payload carries the 16-byte GCM tag appended to the
          // ciphertext; Node wants it supplied separately via `setAuthTag`.
          const ciphertextHex = payload.ciphertext.slice(0, -32);
          const authTagHex = payload.ciphertext.slice(-32);
          const decipher = createDecipheriv(
            "aes-256-gcm",
            sharedSecret,
            Buffer.from(payload.nonce, "hex"),
          );
          decipher.setAuthTag(Buffer.from(authTagHex, "hex"));
          const decrypted = Buffer.concat([
            decipher.update(Buffer.from(ciphertextHex, "hex")),
            decipher.final(),
          ]);
          return decrypted.toString("utf-8");
        },
        catch: (cause) =>
          new LoginDecryptError({ message: `${DECRYPTION_ERROR_MSG}: ${String(cause)}` }),
      }),
  }),
);
