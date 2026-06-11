package org.trade.solana.config;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.TaskScheduler;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

/**
 * 定时任务调度线程池配置。
 *
 * 默认 @Scheduled 使用单线程调度器：任一任务阻塞（如无超时 HTTP hang、毒丸交易重试）
 * 会拖垮全部定时任务（pollDeposits / pollTransactionStatus / retryFailedTransactions 等），
 * 导致充值停止上账。改用多线程池后，单个任务阻塞不再连累其它任务。
 */
@Configuration
public class SchedulingConfig {

    @Bean
    public TaskScheduler taskScheduler() {
        ThreadPoolTaskScheduler scheduler = new ThreadPoolTaskScheduler();
        scheduler.setPoolSize(5);
        scheduler.setThreadNamePrefix("sched-pool-");
        scheduler.setWaitForTasksToCompleteOnShutdown(true);
        scheduler.setAwaitTerminationSeconds(30);
        scheduler.initialize();
        return scheduler;
    }
}
