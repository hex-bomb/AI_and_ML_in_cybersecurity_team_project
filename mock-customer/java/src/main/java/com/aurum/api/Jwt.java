package com.aurum.api;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

final class Jwt {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final long TTL_SECONDS = 12 * 60 * 60;

    private final byte[] secret;

    Jwt(String secret) {
        this.secret = secret.getBytes(StandardCharsets.UTF_8);
    }

    String issue(String userId, String email, String role) {
        long now = System.currentTimeMillis() / 1000;
        Map<String, Object> header = new LinkedHashMap<>();
        header.put("alg", "HS256");
        header.put("typ", "JWT");
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("sub", userId);
        payload.put("email", email);
        payload.put("role", role);
        payload.put("iat", now);
        payload.put("exp", now + TTL_SECONDS);
        try {
            String signingInput =
                b64(MAPPER.writeValueAsBytes(header)) +
                "." +
                b64(MAPPER.writeValueAsBytes(payload));
            return signingInput + "." + b64(sign(signingInput));
        } catch (Exception e) {
            throw new IllegalStateException("cannot issue jwt", e);
        }
    }

    Map<String, Object> verify(String token) {
        try {
            String[] parts = token.split("\\.");
            if (parts.length != 3) {
                return null;
            }
            byte[] expected = sign(parts[0] + "." + parts[1]);
            byte[] actual = Base64.getUrlDecoder().decode(parts[2]);
            if (!MessageDigest.isEqual(expected, actual)) {
                return null;
            }
            Map<String, Object> claims = MAPPER.readValue(
                Base64.getUrlDecoder().decode(parts[1]),
                new TypeReference<Map<String, Object>>() {}
            );
            Object exp = claims.get("exp");
            if (
                !(exp instanceof Number) ||
                ((Number) exp).longValue() < System.currentTimeMillis() / 1000
            ) {
                return null;
            }
            return claims.get("sub") == null ? null : claims;
        } catch (Exception e) {
            return null;
        }
    }

    private byte[] sign(String data) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret, "HmacSHA256"));
        return mac.doFinal(data.getBytes(StandardCharsets.UTF_8));
    }

    private static String b64(byte[] bytes) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }
}
