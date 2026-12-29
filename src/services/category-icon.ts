/** Category icon fallback and Material icon normalization (BeeCount Cloud 1.13). */

export function resolveIconByName(name: string | null | undefined): string {
  if (!name) return 'circle';
  const n = name;
  const has = (...kws: string[]) => kws.some((kw) => n.includes(kw));

  if (has('餐', '饭', '吃', '外卖')) return 'restaurant';
  if (n.includes('打车')) return 'local_taxi';
  if (n.includes('地铁')) return 'subway';
  if (n.includes('公交')) return 'directions_bus';
  if (has('高铁', '火车')) return 'train';
  if (n.includes('飞机')) return 'flight';
  if (has('交通', '出行')) return 'directions_transit';
  if (n === '车' || has('车辆', '车贷', '购车', '爱车')) return 'directions_car';
  if (has('购物', '百货', '网购', '淘宝', '京东')) return 'shopping_bag';
  if (has('社交', '聚会', '朋友', '聚餐')) return 'groups';
  if (n.includes('服饰') || has('衣', '鞋', '裤', '帽')) return 'checkroom';
  if (has('超市', '生鲜', '菜', '粮油', '蔬菜', '水果')) return 'local_grocery_store';
  if (has('娱乐', '游戏', '电影', '影院')) return 'sports_esports';
  if (has('家庭', '家人', '家属')) return 'family_restroom';
  if (has('居家', '家', '家居', '物业', '维修')) return 'chair';
  if (has('美妆', '化妆', '护肤', '美容')) return 'brush';
  if (has('通讯', '话费', '宽带', '流量')) return 'network_cell';
  if (has('订阅', '会员', '流媒体')) return 'subscriptions';
  if (has('礼物', '红包', '礼金', '请客', '人情')) return 'card_giftcard';
  if (has('水', '电', '煤', '燃气')) return 'water_drop';
  if (has('房贷', '按揭', '贷款', '信用卡')) return 'account_balance';
  if (has('住房', '房租', '房', '租')) return 'home';
  if (has('工资', '收入', '奖金', '报销', '兼职', '转账')) return 'attach_money';
  if (has('理财', '利息', '基金', '股票', '退款')) return 'savings';
  if (has('教育', '学习', '培训', '书')) return 'menu_book';
  if (has('医疗', '医院', '药', '体检')) return 'medical_services';
  if (has('宠物', '猫', '狗')) return 'pets';
  if (has('运动', '健身', '球', '跑步')) return 'fitness_center';
  if (has('数码', '电子', '手机', '电脑')) return 'devices_other';
  if (has('旅行', '旅游', '出差', '机票')) return 'card_travel';
  if (has('酒店', '住宿', '民宿')) return 'hotel';
  if (has('烟', '酒', '茶')) return 'local_bar';
  if (has('母婴', '孩子', '奶粉')) return 'child_friendly';
  if (n.includes('停车')) return 'local_parking';
  if (n.includes('加油')) return 'local_gas_station';
  if (has('保养', '维修')) return 'build';
  if (has('汽车', '车辆') || n === '车') return 'directions_car';
  if (has('过路费', '过桥费')) return 'alt_route';
  if (has('快递', '邮寄')) return 'local_shipping';
  if (has('税', '社保', '公积金', '罚款')) return 'receipt_long';
  if (has('捐赠', '公益')) return 'volunteer_activism';
  if (has('工作', '办公', '出差', '职场', '会议')) return 'work';
  return 'circle';
}

export function isMaterialIconType(iconType: unknown): boolean {
  if (iconType === null || iconType === undefined) return true;
  if (typeof iconType !== 'string') return false;
  return ['', 'material'].includes(iconType.trim().toLowerCase());
}

export function ensureMaterialCategoryIcon<T extends Record<string, any>>(payload: T): T {
  if (!isMaterialIconType(payload.iconType)) return payload;
  const icon = payload.icon;
  if (typeof icon === 'string' && icon.trim()) return payload;
  const name = typeof payload.name === 'string' ? payload.name : null;
  return { ...payload, icon: resolveIconByName(name) };
}
