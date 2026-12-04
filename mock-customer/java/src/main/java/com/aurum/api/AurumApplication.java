package com.aurum.api;

import java.io.IOException;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.io.ClassPathResource;
import org.springframework.core.io.Resource;
import org.springframework.http.CacheControl;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.ResourceHandlerRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;
import org.springframework.web.servlet.resource.PathResourceResolver;

@SpringBootApplication
public class AurumApplication {

    public static void main(String[] args) {
        SpringApplication.run(AurumApplication.class, args);
    }

    @Configuration
    static class WebConfig implements WebMvcConfigurer {

        @Override
        public void addCorsMappings(CorsRegistry registry) {
            registry
                .addMapping("/**")
                .allowedOriginPatterns("*")
                .allowedMethods("*")
                .allowedHeaders("*");
        }

        @Override
        public void addResourceHandlers(ResourceHandlerRegistry registry) {
            registry
                .addResourceHandler("/**")
                .addResourceLocations("classpath:/static/")
                .setCacheControl(CacheControl.noCache())
                .resourceChain(true)
                .addResolver(
                    new PathResourceResolver() {
                        @Override
                        protected Resource getResource(
                            String resourcePath,
                            Resource location
                        ) throws IOException {
                            Resource resource = location.createRelative(
                                resourcePath
                            );
                            if (resource.exists() && resource.isReadable()) {
                                return resource;
                            }
                            Resource index = new ClassPathResource(
                                "static/index.html"
                            );
                            return !resourcePath.contains(".") && index.exists()
                                ? index
                                : null;
                        }
                    }
                );
        }
    }
}
