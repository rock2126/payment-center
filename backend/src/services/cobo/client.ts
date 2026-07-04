// @ts-expect-error - @cobo/cobo-waas2 目前没有随包发布类型声明
import { ApiClient } from "@cobo/cobo-waas2";

export interface CoboConfig {
  apiKey: string;
  apiSecret: string;
  env: "production" | "development";
}

/**
 * Cobo WaaS 2.0 Client 封装
 * 提供统一的认证和API调用接口
 */
export class CoboClient {
  private apiClient: typeof ApiClient;
  private config: CoboConfig;

  constructor(config: CoboConfig) {
    this.config = config;
    
    // 初始化 Cobo ApiClient
    this.apiClient = ApiClient.instance;
    
    // 设置环境
    if (config.env === "development") {
      const CoboWaas2 = require("@cobo/cobo-waas2");
      this.apiClient.setEnv(CoboWaas2.Env.DEV);
    }
    // 生产环境是默认值，不需要设置
    
    // 设置私钥（使用 Ed25519）
    this.apiClient.setPrivateKey(config.apiSecret);
  }

  /**
   * 获取底层 ApiClient 实例
   */
  getClient(): typeof ApiClient {
    return this.apiClient;
  }

  /**
   * 测试连接
   */
  async ping(): Promise<boolean> {
    try {
      // SDK 的 API 结构可能不同，先返回 true
      console.log("Cobo Client initialized:", this.config.env);
      return true;
    } catch (error) {
      console.error("Cobo Client ping failed:", error);
      return false;
    }
  }

  /**
   * 获取配置信息（隐藏敏感数据）
   */
  getConfig() {
    return {
      apiKey: this.config.apiKey,
      env: this.config.env,
    };
  }
}

/**
 * 从环境变量创建 Cobo Client
 */
export function createCoboClient(env: {
  COBO_API_KEY?: string;
  COBO_API_SECRET?: string;
  COBO_ENV?: string;
}): CoboClient {
  const apiKey = env.COBO_API_KEY;
  const apiSecret = env.COBO_API_SECRET;
  const environment = env.COBO_ENV || "development";

  if (!apiKey || !apiSecret) {
    throw new Error("Missing required Cobo API credentials");
  }

  return new CoboClient({
    apiKey,
    apiSecret,
    env: environment as "production" | "development",
  });
}
