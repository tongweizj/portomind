// TASK-117：券商账户 API。服务端资源名沿用 source-accounts（同一集合与 _id），界面一律称「券商账户」。
// 账户标识只在提交时发送，响应只有末 4 位。
import { api } from './api.client';

export const listBrokerageAccounts = async () => (await api.get('/source-accounts')).data;

export const getBrokerageAccount = async (id) => (await api.get(`/source-accounts/${id}`)).data;

export const createBrokerageAccount = async (payload) => (await api.post('/source-accounts', payload)).data;

export const updateBrokerageAccount = async (id, patch) => (await api.patch(`/source-accounts/${id}`, patch)).data;

export const deleteBrokerageAccount = async (id) => (await api.delete(`/source-accounts/${id}`)).data;
