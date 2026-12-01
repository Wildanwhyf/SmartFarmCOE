const db = require('../config/db'); // expects a mysql2/promise pool

class SensorService {
  /**
   * Process and store incoming sensor reading, then auto-generate warning alerts.
   */
  async saveReading(payload) {
    const {
      time,
      suhu,
      tekanan,
      humidity,
      kelembapan_tanah = null,
      nitrogen = null,
      phosphorus = null,
      potassium = null,
      rssi = null,
      snr = null,
      status = null,
      frequency = null,
      spreading_factor = null,
      bandwidth = null,
      throughput = null,
      packet_loss = null,
      jitter = null,
      transmission_method = 'UNKNOWN'
    } = payload;

    const connection = await db.getConnection();

    try {
      await connection.beginTransaction();

      // Helper to format any Date object into GMT+7 (Asia/Jakarta) MySQL DATETIME string
      const toWIBString = (dateObj) => {
        return dateObj.toLocaleString('sv-SE', { timeZone: 'Asia/Jakarta' });
      };

      // Calculate Delay (Difference between Server Time and Sensor Payload Time)
      const serverTime = new Date();
      const rawSensorDate = time ? new Date(time) : serverTime;

      let delayMs = null;
      if (time && !isNaN(rawSensorDate.getTime())) {
        delayMs = serverTime.getTime() - rawSensorDate.getTime();
        if (delayMs < 0) delayMs = 0;
      }

      // Convert to GMT+7 (WIB / Jakarta / Surabaya) string for MySQL storage
      const sensorTimeWIB = !isNaN(rawSensorDate.getTime())
        ? toWIBString(rawSensorDate)
        : toWIBString(serverTime);

      const last_activity = sensorTimeWIB;

      // Updated INSERT query including new QoS parameters
      const insertQuery = `
        INSERT INTO sensor_readings 
        (reading_time, kelembapan_tanah, suhu, tekanan, humidity, nitrogen, phosphorus, potassium, rssi, snr, status, frequency, spreading_factor, bandwidth, last_activity, throughput, delay, packet_loss, jitter, transmission_method)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;

      const parseNum = (val) => (val !== null && val !== undefined && val !== '' ? parseFloat(val) : null);
      const parseIntNum = (val) => (val !== null && val !== undefined && val !== '' ? parseInt(val, 10) : null);

      const values = [
        sensorTimeWIB,        // Updated from sensorTime to sensorTimeWIB
        parseNum(kelembapan_tanah),
        parseNum(suhu),
        parseNum(tekanan),
        parseNum(humidity),
        parseNum(nitrogen),
        parseNum(phosphorus),
        parseNum(potassium),
        parseIntNum(rssi),
        parseNum(snr),
        status,
        frequency,
        spreading_factor,
        bandwidth,
        last_activity,        // Uses GMT+7 HH:mm:ss string
        parseNum(throughput),
        delayMs,              // Automatically calculated delay in MS
        parseNum(packet_loss),
        parseNum(jitter),
        transmission_method
      ];

      const [result] = await connection.execute(insertQuery, values);
      const readingId = result.insertId;

      const [thresholds] = await connection.execute(
        'SELECT parameter_name, min_value, max_value FROM threshold_settings WHERE is_enabled = 1'
      );

      const parsedData = {
        kelembapan_tanah: parseNum(kelembapan_tanah),
        suhu: parseNum(suhu),
        tekanan: parseNum(tekanan),
        humidity: parseNum(humidity),
        nitrogen: parseNum(nitrogen),
        phosphorus: parseNum(phosphorus),
        potassium: parseNum(potassium)
      };

      const warningsToInsert = [];

      for (const t of thresholds) {
        const val = parsedData[t.parameter_name];

        if (val === null || val === undefined || isNaN(val)) continue;

        const min = t.min_value !== null ? parseFloat(t.min_value) : null;
        const max = t.max_value !== null ? parseFloat(t.max_value) : null;

        let message = null;
        if (min !== null && val < min) {
          message = `${t.parameter_name} is too low: ${val} (min threshold: ${min})`;
        } else if (max !== null && val > max) {
          message = `${t.parameter_name} is too high: ${val} (max threshold: ${max})`;
        }

        if (message) {
          warningsToInsert.push([readingId, t.parameter_name, val, min, max, message]);
        }
      }

      if (warningsToInsert.length > 0) {
        const warningQuery = `
          INSERT INTO warnings 
          (sensor_reading_id, parameter_name, triggered_value, threshold_min, threshold_max, message)
          VALUES ?
        `;
        await connection.query(warningQuery, [warningsToInsert]);
      }

      await connection.commit();

      return {
        readingId,
        warningsTriggered: warningsToInsert.length
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Fetch the latest sensor reading (Guest, Farmer, Admin).
   */
  async getLiveReading() {
    const query = `
      SELECT * FROM sensor_readings 
      ORDER BY reading_time DESC 
      LIMIT 1
    `;
    const [rows] = await db.execute(query);
    return rows[0] || null;
  }

  /**
     * Fetch paginated sensor history with dynamic time filtering (Farmer, Admin).
     */
  async getHistory(pagination = {}, filters = {}) {
    const page = parseInt(pagination.page, 10) || 1;
    const limit = parseInt(pagination.limit, 10) || 10;
    const offset = (page - 1) * limit;

    let whereClauses = [];
    const queryParams = [];

    // 1. Handle time windows
    if (filters.window && filters.window !== 'all') {
      const intervalMap = {
        '1h': 'INTERVAL 1 HOUR',
        '6h': 'INTERVAL 6 HOUR',
        '24h': 'INTERVAL 24 HOUR',
        '7d': 'INTERVAL 7 DAY',
        '30d': 'INTERVAL 30 DAY'
      };
      const intervalSQL = intervalMap[filters.window];
      if (intervalSQL) {
        whereClauses.push(`reading_time >= NOW() - ${intervalSQL}`);
      }
    } else if (filters.startDate && filters.endDate) {
      whereClauses.push('reading_time BETWEEN ? AND ?');
      queryParams.push(new Date(filters.startDate), new Date(filters.endDate));
    }

    // 2. Handle transmission method (LORA / INTERNET)
    if (filters.method && (filters.method === 'LORA' || filters.method === 'INTERNET')) {
      whereClauses.push('transmission_method = ?');
      queryParams.push(filters.method);
    }

    const whereString = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    // FIX: Masukkan limit dan offset secara langsung ke dalam string untuk mencegah error parameterisasi MySQL
    const dataQuery = `SELECT * FROM sensor_readings ${whereString} ORDER BY reading_time DESC LIMIT ${limit} OFFSET ${offset}`;
    const countQuery = `SELECT COUNT(*) as total FROM sensor_readings ${whereString}`;

    // Gunakan db.execute untuk keamanan parameter lainnya
    const [rows] = await db.execute(dataQuery, queryParams);
    const [[{ total }]] = await db.execute(countQuery, queryParams);

    return {
      data: rows,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  /**
   * Fetch paginated warning notifications with optional status filter (Farmer, Admin).
   */
  async getWarnings(pagination = {}, isAcknowledged = null) {
    const page = parseInt(pagination.page, 10) || 1;
    const limit = parseInt(pagination.limit, 10) || 10;
    const offset = (page - 1) * limit;

    let query = `
      SELECT w.*, 
             sr.reading_time, 
             u.username AS acknowledged_by_username
      FROM warnings w
      JOIN sensor_readings sr ON w.sensor_reading_id = sr.id
      LEFT JOIN users u ON w.acknowledged_by = u.id
    `;

    const params = [];
    if (isAcknowledged !== null) {
      query += ` WHERE w.is_acknowledged = ?`;
      params.push(isAcknowledged ? 1 : 0);
    }

    query += ` ORDER BY w.created_at DESC LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const [rows] = await db.query(query, params);

    // Count Total
    let countQuery = 'SELECT COUNT(*) as total FROM warnings';
    const countParams = [];
    if (isAcknowledged !== null) {
      countQuery += ' WHERE is_acknowledged = ?';
      countParams.push(isAcknowledged ? 1 : 0);
    }

    const [[{ total }]] = await db.query(countQuery, countParams);

    // Count Unacknowledged Badge
    const [[{ unacknowledgedCount }]] = await db.query(
      'SELECT COUNT(*) as unacknowledgedCount FROM warnings WHERE is_acknowledged = 0'
    );

    return {
      data: rows,
      meta: {
        unacknowledgedCount,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit)
        }
      }
    };
  }

  /**
   * Acknowledge/Resolve a warning alert
   */
  async acknowledgeWarning(warningId, userId) {
    const [result] = await db.execute(
      `UPDATE warnings 
       SET is_acknowledged = 1, acknowledged_by = ? 
       WHERE id = ?`,
      [userId, warningId]
    );

    if (result.affectedRows === 0) {
      throw { statusCode: 404, message: 'Warning alert not found' };
    }

    return { message: 'Warning acknowledged successfully' };
  }

  /**
     * Fetch averaged sensor readings over a specific time window or custom date range.
     */
  async getAveragedReadings(filters = {}) {
    let whereClauses = [];
    const queryParams = [];

    if (filters.startDate && filters.endDate) {
      whereClauses.push('reading_time BETWEEN ? AND ?');
      queryParams.push(new Date(filters.startDate), new Date(filters.endDate));
    } else {
      const timeWindow = filters.window || '24h';
      if (timeWindow !== 'all') {
        const intervalMap = {
          '1h': 'INTERVAL 1 HOUR',
          '6h': 'INTERVAL 6 HOUR',
          '24h': 'INTERVAL 24 HOUR',
          '7d': 'INTERVAL 7 DAY',
          '30d': 'INTERVAL 30 DAY'
        };
        const intervalSQL = intervalMap[timeWindow] || intervalMap['24h'];
        whereClauses.push(`reading_time >= NOW() - ${intervalSQL}`);
      }
    }

    if (filters.method && (filters.method === 'LORA' || filters.method === 'INTERNET')) {
      whereClauses.push('transmission_method = ?');
      queryParams.push(filters.method);
    }

    const whereString = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const query = `
      SELECT 
        COUNT(id) AS total_readings,
        ROUND(AVG(suhu), 2) AS avg_suhu,
        ROUND(AVG(tekanan), 2) AS avg_tekanan,
        ROUND(AVG(humidity), 2) AS avg_humidity,
        ROUND(AVG(kelembapan_tanah), 2) AS avg_kelembapan_tanah,
        ROUND(AVG(throughput), 2) AS avg_throughput,
        ROUND(AVG(delay), 0) AS avg_delay,
        ROUND(AVG(packet_loss), 2) AS avg_packet_loss,
        ROUND(AVG(jitter), 2) AS avg_jitter,
        MIN(reading_time) AS window_start,
        MAX(reading_time) AS window_end
      FROM sensor_readings
      ${whereString}
    `;

    const [rows] = await db.execute(query, queryParams);

    return {
      filters,
      summary: rows[0]
    };
  }
}

module.exports = new SensorService();