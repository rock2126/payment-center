package org.trade.solana.utils;

import org.p2p.solanaj.rpc.Cluster;
import org.p2p.solanaj.rpc.RpcClient;

import java.util.concurrent.ConcurrentHashMap;

/**
 * SolanaJ 连接工具类
 */
public class SolanajConnectUtil {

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
	 * @return
	 */
	public static RpcClient connectDevnet() {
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
		return DevnetRpcClient.client;
	}
	/** 静态内部类实现（线程安全）*/
	private static class TestnetRpcClient {
		private static final RpcClient client = new RpcClient(Cluster.TESTNET);
	}

	/**
	 * 连接Solana主网络Mainnet
	 * @return
	 */
	public static RpcClient connectMainnet() {
		return DevnetRpcClient.client;
	}
	/** 静态内部类实现（线程安全）*/
	private static class MainnetRpcClient {
		private static final RpcClient client = new RpcClient(Cluster.MAINNET);
	}

	/**
	 * 连接Solana自定义网络
	 * @return
	 */
	private volatile static ConcurrentHashMap<String, RpcClient> customRpcClient = new ConcurrentHashMap<>();
	public static RpcClient connectCustom(String customNetUrl) {
		if (customRpcClient.get(customNetUrl) == null) {
			synchronized (customRpcClient) {
				if (customRpcClient.get(customNetUrl) == null) {
					customRpcClient.put(customNetUrl, new RpcClient(customNetUrl));
				}
			}
		}
		return customRpcClient.get(customNetUrl);
	}

}
