#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Mullet E2E 测试脚本
"""

import pika
import json
import time
import sys

# RabbitMQ 连接配置
RABBITMQ_HOST = '172.31.31.132'
RABBITMQ_PORT = 5672
RABBITMQ_USER = 'trade'
RABBITMQ_PASS = '1qazse4'

# Exchange 和 Queue
FUNDS_CHANGE_EXCHANGE = 'fundsChangeExchange'
FUNDS_CHANGE_ROUTING_KEY = 'funds.change.record'
FUNDS_STATUS_QUEUE = 'queue.funds.status.receipt'


def get_connection():
    """获取 RabbitMQ 连接"""
    credentials = pika.PlainCredentials(RABBITMQ_USER, RABBITMQ_PASS)
    return pika.BlockingConnection(
        pika.ConnectionParameters(host=RABBITMQ_HOST, port=RABBITMQ_PORT, credentials=credentials)
    )


def send_message(message: dict):
    """发送消息到 fundsChangeExchange"""
    connection = get_connection()
    channel = connection.channel()
    
    # 转成 JSON 字符串
    body = json.dumps(message)
    
    channel.basic_publish(
        exchange=FUNDS_CHANGE_EXCHANGE,
        routing_key=FUNDS_CHANGE_ROUTING_KEY,
        body=body,
        properties=pika.BasicProperties(
            delivery_mode=2,
            content_type='text/plain',  # 使用 text/plain 让 Spring 识别为 String
            content_encoding='UTF-8'
        )
    )
    print(f"✅ 消息已发送到 {FUNDS_CHANGE_EXCHANGE}")
    print(json.dumps(message, indent=2, ensure_ascii=False))
    connection.close()


def listen_receipt(timeout=30):
    """监听回执队列"""
    connection = get_connection()
    channel = connection.channel()
    
    print(f"\n🎧 监听回执队列: {FUNDS_STATUS_QUEUE} (超时: {timeout}秒)")
    
    received = []
    
    def callback(ch, method, properties, body):
        message = json.loads(body)
        print(f"\n{'='*50}")
        print(f"📨 收到回执:")
        print(json.dumps(message, indent=2, ensure_ascii=False))
        print(f"{'='*50}")
        received.append(message)
        ch.basic_ack(delivery_tag=method.delivery_tag)
    
    channel.basic_consume(queue=FUNDS_STATUS_QUEUE, on_message_callback=callback)
    
    # 非阻塞消费，设置超时
    start = time.time()
    while time.time() - start < timeout:
        connection.process_data_events(time_limit=1)
        if received:
            break
    
    connection.close()
    return received


def test_create_wallet():
    """TC-001: 创建钱包"""
    print("\n" + "="*60)
    print("📋 TC-001: 创建钱包")
    print("="*60)
    
    message = {
        "syncId": int(time.time() * 1000),
        "tradeAccountId": 171274779,
        "changeType": 0,
        "amount": "0",
        "currency": "USDC",
        "timestamp": int(time.time() * 1000),
        "remark": "E2E测试-创建钱包"
    }
    send_message(message)
    
    print("\n⏳ 等待回执...")
    receipts = listen_receipt(timeout=15)
    
    if receipts:
        print("✅ TC-001 通过: 收到回执")
        return True
    else:
        print("⚠️ TC-001: 未收到回执 (可能需要检查 mpx-trade 服务)")
        return False


def test_withdraw():
    """TC-003: 提现"""
    print("\n" + "="*60)
    print("📋 TC-003: 提现")
    print("="*60)
    
    message = {
        "syncId": int(time.time() * 1000),
        "tradeAccountId": 171274779,
        "walletAddress": "2AVYX4u79TtqvGCbuodJiFCj9MFwxPAJnYZXJKsytHRs",  # 使用刚创建的钱包地址
        "changeType": 2,
        "amount": "1.00",
        "currency": "USDC",
        "businessId": f"WITHDRAW-E2E-{int(time.time())}",
        "timestamp": int(time.time() * 1000),
        "remark": "E2E测试-提现",
        "toAddress": "4AiFD35M6ZmddV9BbG6mKxvABMq8aeqz4usJSsT7c17w"  # 使用有效的 Solana 地址
    }
    send_message(message)
    
    print("\n⏳ 等待回执...")
    receipts = listen_receipt(timeout=15)
    
    if receipts:
        print("✅ TC-003 通过: 收到回执")
        return True
    else:
        print("⚠️ TC-003: 未收到回执")
        return False


def test_consume():
    """TC-004: 消费"""
    print("\n" + "="*60)
    print("📋 TC-004: 消费")
    print("="*60)
    
    message = {
        "syncId": int(time.time() * 1000),
        "tradeAccountId": 171274779,
        "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
        "changeType": 3,
        "amount": "5.00",
        "currency": "USDC",
        "businessId": f"CONSUME-E2E-{int(time.time())}",
        "timestamp": int(time.time() * 1000),
        "remark": "E2E测试-消费"
    }
    send_message(message)
    
    print("\n⏳ 等待回执...")
    receipts = listen_receipt(timeout=15)
    
    if receipts:
        print("✅ TC-004 通过: 收到回执")
        return True
    else:
        print("⚠️ TC-004: 未收到回执")
        return False


def test_refund():
    """TC-005: 退款"""
    print("\n" + "="*60)
    print("📋 TC-005: 退款")
    print("="*60)
    
    message = {
        "syncId": int(time.time() * 1000),
        "tradeAccountId": 171274779,
        "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
        "changeType": 4,
        "amount": "5.00",
        "currency": "USDC",
        "businessId": f"REFUND-E2E-{int(time.time())}",
        "timestamp": int(time.time() * 1000),
        "remark": "E2E测试-退款"
    }
    send_message(message)
    
    print("\n⏳ 等待回执...")
    receipts = listen_receipt(timeout=15)
    
    if receipts:
        print("✅ TC-005 通过: 收到回执")
        return True
    else:
        print("⚠️ TC-005: 未收到回执")
        return False


def check_mq_setup():
    """检查 MQ Exchange/Queue 是否存在"""
    print("\n" + "="*60)
    print("🔍 检查 MQ 配置")
    print("="*60)
    
    try:
        connection = get_connection()
        channel = connection.channel()
        
        # 检查 Exchange
        channel.exchange_declare(exchange=FUNDS_CHANGE_EXCHANGE, exchange_type='topic', passive=True)
        print(f"✅ Exchange {FUNDS_CHANGE_EXCHANGE} 存在")
        
        # 检查 Queue
        result = channel.queue_declare(queue=FUNDS_STATUS_QUEUE, passive=True)
        print(f"✅ Queue {FUNDS_STATUS_QUEUE} 存在 (消息数: {result.method.message_count})")
        
        connection.close()
        return True
    except Exception as e:
        print(f"❌ MQ 配置检查失败: {e}")
        return False


def run_all_tests():
    """运行所有测试"""
    print("\n" + "="*60)
    print("🚀 Mullet E2E 测试开始")
    print("="*60)
    
    # 检查 MQ 配置
    if not check_mq_setup():
        print("\n❌ MQ 配置检查失败，终止测试")
        return
    
    results = {}
    
    # TC-001: 创建钱包
    results['TC-001'] = test_create_wallet()
    time.sleep(2)
    
    # TC-003: 提现
    results['TC-003'] = test_withdraw()
    time.sleep(2)
    
    # TC-004: 消费
    results['TC-004'] = test_consume()
    time.sleep(2)
    
    # TC-005: 退款
    results['TC-005'] = test_refund()
    
    # 汇总
    print("\n" + "="*60)
    print("📊 测试结果汇总")
    print("="*60)
    for tc, passed in results.items():
        status = "✅ 通过" if passed else "⚠️ 待验证"
        print(f"  {tc}: {status}")
    
    passed_count = sum(1 for v in results.values() if v)
    print(f"\n通过率: {passed_count}/{len(results)}")


if __name__ == '__main__':
    if len(sys.argv) > 1:
        cmd = sys.argv[1]
        if cmd == 'wallet':
            test_create_wallet()
        elif cmd == 'withdraw':
            test_withdraw()
        elif cmd == 'consume':
            test_consume()
        elif cmd == 'refund':
            test_refund()
        elif cmd == 'check':
            check_mq_setup()
        elif cmd == 'all':
            run_all_tests()
        else:
            print(f"未知命令: {cmd}")
            print("可用命令: wallet, withdraw, consume, refund, check, all")
    else:
        run_all_tests()
