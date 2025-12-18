package org.trade.solana.config;

import org.springblade.core.secure.registry.SecureRegistry;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * BladeX 安全配置
 * 配置跳过认证的接口
 */
@Configuration
public class BladeSecureConfiguration {

    @Bean
    public SecureRegistry secureRegistry() {
        return new SecureRegistry()
            // 关闭令牌严格模式
            .strictToken(false)
            // 关闭请求头严格模式
            .strictHeader(false)
            // 跳过 Feign 内部接口认证
            .skipUrl("/solanajFeign/**")
            // 跳过健康检查
            .skipUrl("/actuator/**");
    }
}
