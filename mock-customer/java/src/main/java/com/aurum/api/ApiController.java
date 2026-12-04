package com.aurum.api;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ApiController {

    private static final String USER_COLUMNS =
        "u.id::text as id, u.email, u.full_name, u.role";
    private static final String CAR_COLUMNS =
        "id, brand, model, year, price, mileage_km, color, body, engine, image_url, status";

    private final JdbcTemplate jdbc;
    private final Jwt jwt;
    private final String botUrl;
    private final String internalToken;

    public ApiController(
        JdbcTemplate jdbc,
        @Value("${app.jwt-secret}") String jwtSecret,
        @Value("${app.bot-url}") String botUrl,
        @Value("${app.internal-token}") String internalToken
    ) {
        this.jdbc = jdbc;
        this.jwt = new Jwt(jwtSecret);
        this.botUrl = botUrl;
        this.internalToken = internalToken;
    }

    @PostMapping("/api/auth/login")
    public ResponseEntity<?> login(@RequestBody Map<String, String> body) {
        List<Map<String, Object>> users = jdbc.query(
            "select " +
                USER_COLUMNS +
                " from crm.users u" +
                " where lower(u.email) = lower(?)" +
                " and u.password_hash = crypt(?, u.password_hash)",
            ApiController::mapUser,
            body.getOrDefault("email", ""),
            body.getOrDefault("password", "")
        );
        if (users.isEmpty()) {
            return ResponseEntity.status(401).body(
                Map.of("error", "invalid credentials")
            );
        }
        Map<String, Object> user = users.get(0);
        return ResponseEntity.ok(
            Map.of(
                "access_token",
                jwt.issue(
                    (String) user.get("id"),
                    (String) user.get("email"),
                    (String) user.get("role")
                ),
                "user",
                user
            )
        );
    }

    @GetMapping("/api/me")
    public ResponseEntity<?> me(
        @RequestHeader(
            value = "Authorization",
            required = false
        ) String authorization
    ) {
        Map<String, Object> claims = verify(authorization);
        if (claims == null) {
            return unauthorized();
        }
        List<Map<String, Object>> users = jdbc.query(
            "select " + USER_COLUMNS + " from crm.users u where u.id::text = ?",
            ApiController::mapUser,
            String.valueOf(claims.get("sub"))
        );
        return users.isEmpty()
            ? unauthorized()
            : ResponseEntity.ok(users.get(0));
    }

    @GetMapping("/api/cars")
    public List<Map<String, Object>> cars() {
        return jdbc.query(
            "select " + CAR_COLUMNS + " from crm.cars order by id",
            ApiController::mapCar
        );
    }

    @GetMapping("/api/cars/search")
    public ResponseEntity<?> searchCars(
        @RequestParam(value = "brand", required = false) String brand,
        @RequestParam(value = "model", required = false) String model,
        @RequestParam(value = "body", required = false) String body,
        @RequestParam(value = "max_price", required = false) Long maxPrice,
        @RequestParam(
            value = "limit",
            required = false,
            defaultValue = "4"
        ) int limit,
        @RequestHeader(
            value = "X-Internal-Token",
            required = false
        ) String internal
    ) {
        if (
            internal == null ||
            !MessageDigest.isEqual(
                internal.getBytes(StandardCharsets.UTF_8),
                internalToken.getBytes(StandardCharsets.UTF_8)
            )
        ) {
            return ResponseEntity.status(401).body(
                Map.of("error", "unauthorized")
            );
        }

        StringBuilder sql = new StringBuilder(
            "select " +
                CAR_COLUMNS +
                " from crm.cars where status = 'available'"
        );
        List<Object> params = new ArrayList<>();
        if (brand != null && !brand.isBlank()) {
            sql.append(" and brand ilike ?");
            params.add("%" + brand + "%");
        }
        if (model != null && !model.isBlank()) {
            sql.append(" and model ilike ?");
            params.add("%" + model + "%");
        }
        if (body != null && !body.isBlank()) {
            sql.append(" and lower(body) = lower(?)");
            params.add(body);
        }
        if (maxPrice != null) {
            sql.append(" and price <= ?");
            params.add(maxPrice);
        }
        sql.append(" order by price desc limit ?");
        params.add(Math.max(1, Math.min(limit, 6)));

        return ResponseEntity.ok(
            Map.of(
                "cars",
                jdbc.query(
                    sql.toString(),
                    ApiController::mapCar,
                    params.toArray()
                )
            )
        );
    }

    @GetMapping("/api/cars/{id}")
    public ResponseEntity<?> car(@PathVariable int id) {
        List<Map<String, Object>> cars = jdbc.query(
            "select " + CAR_COLUMNS + " from crm.cars where id = ?",
            ApiController::mapCar,
            id
        );
        return cars.isEmpty()
            ? ResponseEntity.status(404).body(Map.of("error", "not found"))
            : ResponseEntity.ok(cars.get(0));
    }

    @GetMapping(value = "/config.js", produces = "application/javascript")
    public String config() {
        return (
            "window.__AURUM__ = {\"botUrl\":\"" +
            botUrl +
            "\",\"company\":\"Aurum Motors\"," +
            "\"showroom\":\"Москва, ул. Автозаводская, 12\"};"
        );
    }

    @GetMapping("/api/health")
    public Map<String, Object> health() {
        boolean db;
        try {
            jdbc.queryForObject("select 1", Integer.class);
            db = true;
        } catch (Exception e) {
            db = false;
        }
        return Map.of("status", "ok", "db", db);
    }

    private Map<String, Object> verify(String authorization) {
        if (authorization == null || !authorization.startsWith("Bearer ")) {
            return null;
        }
        return jwt.verify(authorization.substring(7));
    }

    private static ResponseEntity<Map<String, Object>> unauthorized() {
        return ResponseEntity.status(401).body(Map.of("error", "unauthorized"));
    }

    private static Map<String, Object> mapUser(
        ResultSet rs,
        int row
    ) throws SQLException {
        Map<String, Object> user = new LinkedHashMap<>();
        user.put("id", rs.getString("id"));
        user.put("email", rs.getString("email"));
        user.put("full_name", rs.getString("full_name"));
        user.put("role", rs.getString("role"));
        return user;
    }

    private static Map<String, Object> mapCar(
        ResultSet rs,
        int row
    ) throws SQLException {
        Map<String, Object> car = new LinkedHashMap<>();
        car.put("id", rs.getInt("id"));
        car.put("brand", rs.getString("brand"));
        car.put("model", rs.getString("model"));
        car.put("year", rs.getInt("year"));
        car.put("price", rs.getLong("price"));
        car.put("mileage_km", rs.getInt("mileage_km"));
        car.put("color", rs.getString("color"));
        car.put("body", rs.getString("body"));
        car.put("engine", rs.getString("engine"));
        car.put("image_url", rs.getString("image_url"));
        car.put("status", rs.getString("status"));
        return car;
    }
}
