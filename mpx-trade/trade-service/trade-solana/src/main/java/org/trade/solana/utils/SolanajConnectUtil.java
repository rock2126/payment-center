package org.trade.solana.utils;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import org.p2p.solanaj.rpc.Cluster;
import org.p2p.solanaj.rpc.RpcClient;

import java.util.concurrent.ConcurrentHashMap;

/**
 * SolanaJ 连接工具类
 * 支持自定义 RPC URL 配置，优先使用自定义 URL，否则使用 Solana 公共节点
 */
public class SolanajConnectUtil {

	/** 自定义 RPC URL 配置 */
	private static volatile String customMainnetRpcUrl = null;
	private static volatile String customMainnetWsUrl = null;
	private static volatile String customDevnetRpcUrl = null;
	private static volatile String customDevnetWsUrl = null;

	/** 缓存自定义 RPC 客户端 */
	private static volatile ConcurrentHashMap<String, RpcClient> customRpcClient = new ConcurrentHashMap<>();

	/**
	 * 配置自定义 Mainnet RPC URL
	 * @param rpcUrl RPC URL (例如: https://rpc.ankr.com/solana/xxx)
	 * @param wsUrl WebSocket URL (例如: wss://rpc.ankr.com/solana/ws/xxx)
	 */
	public static void configureMainnet(String rpcUrl, String wsUrl) {
		customMainnetRpcUrl = rpcUrl;
		customMainnetWsUrl = wsUrl;
	}

	/**
	 * 配置自定义 Devnet RPC URL
	 * @param rpcUrl RPC URL
	 * @param wsUrl WebSocket URL
	 */
	public static void configureDevnet(String rpcUrl, String wsUrl) {
		customDevnetRpcUrl = rpcUrl;
		customDevnetWsUrl = wsUrl;
	}

	/**
	 * 获取 Mainnet WebSocket URL
	 */
	public static String getMainnetWsUrl() {
		return customMainnetWsUrl != null ? customMainnetWsUrl : "wss://api.mainnet-beta.solana.com";
	}

	/**
	 * 获取 Devnet WebSocket URL
	 */
	public static String getDevnetWsUrl() {
		return customDevnetWsUrl != null ? customDevnetWsUrl : "wss://api.devnet.solana.com";
	}

	/**
	 * 连接Solana本地网络Localnet
	 * @return
	 */
	public static RpcClient connectLocalnet() {
		return LocalnetRpcClient.client;
	}
	/** 静态内部类实现（线程安全）*/
	private static class LocalnetRpcClient {
		private static final RpcClient client = new RpcClient("http://localhost:8899");
	}

	/**
	 * 连接Solana开发网络Devnet
	 * 如果配置了自定义 URL，使用自定义的；否则使用 Solana 公共节点
	 * @return
	 */
	public static RpcClient connectDevnet() {
		if (customDevnetRpcUrl != null) {
			return connectCustom(customDevnetRpcUrl);
		}
		return DevnetRpcClient.client;
	}
	/** 静态内部类实现（线程安全）*/
	private static class DevnetRpcClient {
		private static final RpcClient client = new RpcClient(Cluster.DEVNET);
	}

	/**
	 * 连接Solana测试网络Testnet
	 * @return
	 */
	public static RpcClient connectTestnet() {
		return TestnetRpcClient.client;
	}
	/** 静态内部类实现（线程安全）*/
	private static class TestnetRpcClient {
		private static final RpcClient client = new RpcClient(Cluster.TESTNET);
	}

	/**
	 * 连接Solana主网络Mainnet
	 * 如果配置了自定义 URL，使用自定义的；否则使用 Solana 公共节点
	 * @return
	 */
	public static RpcClient connectMainnet() {
		if (customMainnetRpcUrl != null) {
			return connectCustom(customMainnetRpcUrl);
		}
		return MainnetRpcClient.client;
	}
	/** 静态内部类实现（线程安全）*/
	private static class MainnetRpcClient {
		private static final RpcClient client = new RpcClient(Cluster.MAINNET);
	}

	/**
	 * 连接Solana自定义网络
	 * @param customNetUrl 自定义 RPC URL
	 * @return
	 */
	/**
	 * Ankr 白名单按 API key 校验请求的 Referer/Origin（否则报 "Origin not allowed"），
	 * 与 backend（ankr-fetch-patch.ts）保持一致的域名，确保 Java 直连 Ankr 时不被拒绝。
	 */
	private static final String ANKR_WHITELIST_ORIGIN = "https://api.mulletfinance.xyz";

	public static RpcClient connectCustom(String customNetUrl) {
		if (customRpcClient.get(customNetUrl) == null) {
			synchronized (customRpcClient) {
				if (customRpcClient.get(customNetUrl) == null) {
					RpcClient client = customNetUrl.contains("rpc.ankr.com")
						? new RpcClient(customNetUrl, ankrAwareHttpClient())
						: new RpcClient(customNetUrl);
					customRpcClient.put(customNetUrl, client);
				}
			}
		}
		return customRpcClient.get(customNetUrl);
	}

	private static OkHttpClient ankrAwareHttpClient() {
		return new OkHttpClient.Builder()
			.addInterceptor(chain -> {
				Request request = chain.request().newBuilder()
					.header("Referer", ANKR_WHITELIST_ORIGIN)
					.header("Origin", ANKR_WHITELIST_ORIGIN)
					.build();
				return chain.proceed(request);
			})
			.build();
	}

	/**
	 * 清除缓存的自定义 RPC 客户端（用于重新配置时）
	 */
	public static void clearCustomClientCache() {
		customRpcClient.clear();
	}

}
