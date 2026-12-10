// 只读打开目标快照（#116）。三道防线：
// 1. 调用方只拿到 listCollections / find / countDocuments 三个方法，没有写方法可调；
// 2. 记录驱动实际发出的每条命令，出现清单外的命令即视为失败（finish 抛错，不产出结果）；
// 3. 操作文档要求使用仅有 read 角色的数据库账号。

const mongoose = require('mongoose');
const { AccountAuditError } = require('./errors');

const READ_COMMANDS = new Set(['listCollections', 'find', 'getMore', 'killCursors', 'aggregate', 'endSessions', 'hello', 'ping']);
const WRITE_STAGES = ['$out', '$merge'];

const isRead = ({ commandName, command }) => READ_COMMANDS.has(commandName)
  && !(command.pipeline || []).some(stage => WRITE_STAGES.some(key => key in stage));

/** 连接串须自带库名；缺省库名会落到 test，不能替操作者猜。 */
function databaseNameOf(uri) {
  const name = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/.exec(uri)?.[1];
  if (!name) throw new AccountAuditError('INVALID_URI', '连接串须为 mongodb:// 或 mongodb+srv:// 并显式包含库名');
  return decodeURIComponent(name);
}

async function openReadOnlyDatabase(uri) {
  const name = databaseNameOf(uri);
  const client = new mongoose.mongo.MongoClient(uri, {
    monitorCommands: true, retryWrites: false, appName: 'portomind-account-audit'
  });
  const commands = {};
  const violations = new Set();
  client.on('commandStarted', event => {
    commands[event.commandName] = (commands[event.commandName] || 0) + 1;
    if (!isRead(event)) violations.add(event.commandName);
  });
  try {
    await client.connect();
  } catch (error) {
    await client.close();
    throw error;
  }
  const db = client.db(name);
  return {
    db: {
      databaseName: name,
      listCollections: (...args) => db.listCollections(...args),
      collection: collectionName => {
        const collection = db.collection(collectionName);
        return { find: filter => collection.find(filter), countDocuments: filter => collection.countDocuments(filter) };
      }
    },
    /** 已发出的命令计数；出现非只读命令则抛错。 */
    finish() {
      if (violations.size) throw new AccountAuditError('WRITE_DETECTED', `检测到非只读命令：${[...violations].join('、')}`);
      return { ...commands };
    },
    close: () => client.close()
  };
}

module.exports = { databaseNameOf, openReadOnlyDatabase };
