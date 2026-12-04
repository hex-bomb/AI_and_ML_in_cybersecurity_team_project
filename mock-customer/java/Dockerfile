FROM node:22-alpine AS web
WORKDIR /repo

RUN mkdir -p mock-customer/java/src/main/resources/static
COPY chat-headless ./chat-headless
COPY mock-customer/web ./mock-customer/web

RUN cd chat-headless && npm install && npm run build

RUN cd mock-customer/web && npm install --install-links && npm run build

FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /repo
COPY mock-customer/java/pom.xml ./mock-customer/java/
RUN cd mock-customer/java && mvn -q -B dependency:go-offline
COPY mock-customer/java ./mock-customer/java
COPY --from=web /repo/mock-customer/java/src/main/resources/static ./mock-customer/java/src/main/resources/static
RUN cd mock-customer/java && mvn -q -B -DskipTests package

FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=build /repo/mock-customer/java/target/*.jar app.jar
EXPOSE 8081
ENTRYPOINT ["java", "-jar", "app.jar"]
