package org.trade.solana.log;

import ch.qos.logback.classic.spi.IThrowableProxy;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.AppenderBase;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * ERROR 级别日志 -> Lark webhook 告警（trade-solana 实际用 Logback，而非 blade-core-log4j2）。
 * <p>
 * 只在配置了 {@code LARK_ERROR_WEBHOOK_URL}（env）或 {@code lark.error.webhook}（system property）
 * 时才生效，否则完全 no-op。
 * <p>
 * 历史教训（trade-solana 曾因单线程 @Scheduled 被无超时 HTTP 拖死导致充值不上账）：
 * 本 appender 的网络 IO 一律丢到独立的单线程有界队列异步执行，append() 本身绝不阻塞调用线程；
 * 队列满/发送异常一律静默丢弃，不重试、不抛出。
 */
public class LarkAlertAppender extends AppenderBase<ILoggingEvent> {

	private static final String WEBHOOK_URL = resolveWebhookUrl();

	/** 同一 logger+message 5 分钟内只报一次，避免刷屏 */
	private static final long DEDUP_WINDOW_MS = 5 * 60 * 1000L;
	/** 错误风暴保护：每分钟最多发这么多条 */
	private static final int MAX_PER_MINUTE = 10;

	private static final ConcurrentHashMap<String, Long> lastSentAt = new ConcurrentHashMap<>();
	private static final AtomicInteger sentThisMinute = new AtomicInteger(0);
	private static volatile long minuteWindowStart = 0L;

	private static final HttpClient httpClient = HttpClient.newBuilder()
		.connectTimeout(Duration.ofSeconds(3))
		.build();

	private static final ExecutorService executor = new ThreadPoolExecutor(
		1, 1, 0L, TimeUnit.MILLISECONDS,
		new ArrayBlockingQueue<>(200),
		r -> {
			Thread t = new Thread(r, "lark-alert-sender");
			t.setDaemon(true);
			return t;
		},
		new ThreadPoolExecutor.DiscardPolicy()
	);

	private static String resolveWebhookUrl() {
		String fromEnv = System.getenv("LARK_ERROR_WEBHOOK_URL");
		if (fromEnv != null && !fromEnv.isBlank()) {
			return fromEnv;
		}
		String fromProp = System.getProperty("lark.error.webhook");
		if (fromProp != null && !fromProp.isBlank()) {
			return fromProp;
		}
		return "";
	}

	@Override
	protected void append(ILoggingEvent event) {
		if (WEBHOOK_URL.isBlank()) {
			return;
		}
		try {
			String loggerName = event.getLoggerName();
			String message = event.getFormattedMessage();
			IThrowableProxy thrown = event.getThrowableProxy();

			String dedupKey = loggerName + "|" + message;
			long now = System.currentTimeMillis();
			Long last = lastSentAt.get(dedupKey);
			if (last != null && now - last < DEDUP_WINDOW_MS) {
				return;
			}
			if (!withinRateCap(now)) {
				return;
			}
			lastSentAt.put(dedupKey, now);
			if (lastSentAt.size() > 2000) {
				lastSentAt.clear();
			}

			String appName = System.getProperty("spring.application.name", "trade-solana");
			String text = buildText(appName, resolveEnvLabel(), loggerName, message, thrown);
			executor.execute(() -> send(text));
		} catch (Exception ignored) {
			// 告警本身绝不能影响正常日志/业务流程
		}
	}

	private static synchronized boolean withinRateCap(long now) {
		if (now - minuteWindowStart > 60_000L) {
			minuteWindowStart = now;
			sentThisMinute.set(0);
		}
		return sentThisMinute.incrementAndGet() <= MAX_PER_MINUTE;
	}

	/** 环境名（进告警标题，一眼区分 prod/test/dev）。取 spring.profiles.active，回落 env SPRING_PROFILES_ACTIVE。 */
	private static String resolveEnvLabel() {
		String prof = System.getProperty("spring.profiles.active");
		if (prof == null || prof.isBlank()) {
			prof = System.getenv("SPRING_PROFILES_ACTIVE");
		}
		return (prof == null || prof.isBlank()) ? "unknown" : prof;
	}

	private static String buildText(String appName, String envLabel, String loggerName, String message, IThrowableProxy thrown) {
		StringBuilder sb = new StringBuilder();
		sb.append("🚨 [").append(appName).append('/').append(envLabel).append("] ERROR\n")
			.append("logger: ").append(loggerName).append('\n')
			.append("message: ").append(message);
		if (thrown != null) {
			sb.append("\nexception: ").append(thrown.getClassName())
				.append(": ").append(thrown.getMessage());
		}
		return sb.toString();
	}

	private static void send(String text) {
		try {
			String body = "{\"msg_type\":\"text\",\"content\":{\"text\":\"" + escapeJson(text) + "\"}}";
			HttpRequest request = HttpRequest.newBuilder()
				.uri(URI.create(WEBHOOK_URL))
				.timeout(Duration.ofSeconds(5))
				.header("Content-Type", "application/json")
				.POST(HttpRequest.BodyPublishers.ofString(body))
				.build();
			httpClient.send(request, HttpResponse.BodyHandlers.discarding());
		} catch (Exception ignored) {
			// 发送失败不重试，避免告警链路自己变成新的故障源
		}
	}

	private static String escapeJson(String s) {
		StringBuilder out = new StringBuilder(s.length() + 16);
		for (int i = 0; i < s.length(); i++) {
			char c = s.charAt(i);
			switch (c) {
				case '"':
					out.append("\\\"");
					break;
				case '\\':
					out.append("\\\\");
					break;
				case '\n':
					out.append("\\n");
					break;
				case '\r':
					out.append("\\r");
					break;
				case '\t':
					out.append("\\t");
					break;
				default:
					if (c < 0x20) {
						out.append(String.format("\\u%04x", (int) c));
					} else {
						out.append(c);
					}
			}
		}
		return out.toString();
	}
}
