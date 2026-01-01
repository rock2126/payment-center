/**
 * 测试 CoinGecko 价格 API
 * 
 * 运行: npx tsx scripts/test-price-api.ts
 */

interface PriceResponse {
  [key: string]: {
    usd: number;
  };
}

const COINGECKO_TOKEN_IDS: Record<string, string> = {
  'ethereum': 'ethereum',
  'arbitrum': 'ethereum',
  'bsc': 'binancecoin',
  'tron': 'tron',
  'polygon': 'matic-network',
  'base': 'ethereum',
  'optimism': 'ethereum',
  'avalanche': 'avalanche-2',
};

async function testPriceAPI() {
  console.log('🔍 Testing CoinGecko Price API\n');
  
  const chains = ['ethereum', 'bsc', 'tron', 'polygon', 'avalanche'];
  
  for (const chain of chains) {
    const coinGeckoId = COINGECKO_TOKEN_IDS[chain];
    
    try {
      console.log(`📊 Fetching price for ${chain} (${coinGeckoId})...`);
      
      const url = `https://api.coingecko.com/api/v3/simple/price?ids=${coinGeckoId}&vs_currencies=usd`;
      const response = await fetch(url, {
        headers: {
          'Accept': 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error(`API error: ${response.status} ${response.statusText}`);
      }

      const data = await response.json() as PriceResponse;
      const price = data[coinGeckoId]?.usd;

      if (!price || price <= 0) {
        throw new Error(`Invalid price data`);
      }

      console.log(`✅ ${chain.toUpperCase()}: $${price.toFixed(2)}\n`);
      
      // 添加延迟避免 rate limit
      await new Promise(resolve => setTimeout(resolve, 1000));
      
    } catch (error: any) {
      console.error(`❌ ${chain.toUpperCase()}: ${error.message}\n`);
    }
  }
  
  console.log('✅ Price API test completed');
}

// 运行测试
testPriceAPI().catch(console.error);
