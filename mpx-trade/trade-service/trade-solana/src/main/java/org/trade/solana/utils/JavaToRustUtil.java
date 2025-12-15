package org.trade.solana.utils;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * Java => Rust 类型转换工具类
 */
public final class JavaToRustUtil {
    private JavaToRustUtil() {} // 禁止实例化

    // ========== Java → byte[] (小端序，兼容 Rust) ==========
    public static byte[] toBytes(short value) {
        return ByteBuffer.allocate(2)
                .order(ByteOrder.LITTLE_ENDIAN) // 关键：设置为小端序
                .putShort(value)
                .array();
    }

    public static byte[] toBytes(int value) {
        return ByteBuffer.allocate(4)
                .order(ByteOrder.LITTLE_ENDIAN) // 关键：设置为小端序
                .putInt(value)
                .array();
    }

    public static byte[] toBytes(long value) {
        return ByteBuffer.allocate(8)
                .order(ByteOrder.LITTLE_ENDIAN) // 关键：设置为小端序
                .putLong(value)
                .array();
    }

    public static byte[] toBytes(float value) {
        return ByteBuffer.allocate(4)
                .order(ByteOrder.LITTLE_ENDIAN) // 关键：设置为小端序
                .putFloat(value)
                .array();
    }

    public static byte[] toBytes(double value) {
        return ByteBuffer.allocate(8)
                .order(ByteOrder.LITTLE_ENDIAN) // 关键：设置为小端序
                .putDouble(value)
                .array();
    }

    public static byte[] toBytes(char value) {
        return ByteBuffer.allocate(2)
                .order(ByteOrder.LITTLE_ENDIAN) // 关键：设置为小端序
                .putChar(value)
                .array();
    }

    /**
     * 字符串序列化规则
     * Solana 要求字符串以 4字节长度（小端序） 开头
     * @param str
     * @return
     */
    public static byte[] toBytes(String str) {
        byte[] strBytes = str.getBytes(StandardCharsets.UTF_8);
        ByteBuffer buffer = ByteBuffer.allocate(4 + strBytes.length)
                .order(ByteOrder.LITTLE_ENDIAN)
                .putInt(strBytes.length) // 4字节长度前缀
                .put(strBytes);         // UTF-8字节
        return buffer.array();
    }

    /**
     * String[] → byte[]
     * @param strings
     * @return
     */
    public static byte[] stringArrayToBytes(String[] strings) {
        List<byte[]> stringBytesList = new ArrayList<>();
        int totalLength = 0;

        // 1. 计算总字节数（每个字符串长度 + 字符串数据）
        for (String s : strings) {
            byte[] bytes = s.getBytes(StandardCharsets.UTF_8);
            stringBytesList.add(bytes);
            totalLength += 4 + bytes.length; // 4 bytes (int) 存储字符串长度
        }

        // 2. 分配 ByteBuffer 并写入数据
        ByteBuffer buffer = ByteBuffer.allocate(totalLength);
        for (byte[] bytes : stringBytesList) {
            buffer.order(ByteOrder.BIG_ENDIAN);
            buffer.putInt(bytes.length); // 写入字符串长度
            buffer.put(bytes);          // 写入字符串数据
        }

        return buffer.array();
    }

    // ========== byte[] → Java (小端序，兼容 Rust) ==========
    public static short toShort(byte[] bytes) {
        return ByteBuffer.wrap(bytes)
                .order(ByteOrder.LITTLE_ENDIAN)
                .getShort();
    }

    public static int toInt(byte[] bytes) {
        return ByteBuffer.wrap(bytes)
                .order(ByteOrder.LITTLE_ENDIAN)
                .getInt();
    }

    public static long toLong(byte[] bytes) {
        return ByteBuffer.wrap(bytes)
                .order(ByteOrder.LITTLE_ENDIAN)
                .getLong();
    }

    public static float toFloat(byte[] bytes) {
        return ByteBuffer.wrap(bytes)
                .order(ByteOrder.LITTLE_ENDIAN)
                .getFloat();
    }

    public static double toDouble(byte[] bytes) {
        return ByteBuffer.wrap(bytes)
                .order(ByteOrder.LITTLE_ENDIAN)
                .getDouble();
    }

    public static char toChar(byte[] bytes) {
        return ByteBuffer.wrap(bytes)
                .order(ByteOrder.LITTLE_ENDIAN)
                .getChar();
    }

}
