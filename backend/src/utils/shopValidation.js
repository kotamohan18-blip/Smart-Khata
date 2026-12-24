export const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
export const SHOP_NAME_MIN_LENGTH = 2;
export const SHOP_NAME_MAX_LENGTH = 120;
export const SHOP_ADDRESS_MIN_LENGTH = 5;
export const SHOP_ADDRESS_MAX_LENGTH = 300;

export const validateShopProfileInput = ({ shopName, shopPhone, address }) => {
  const errors = [];

  const cleanShopName = typeof shopName === 'string' ? shopName.trim() : '';
  if (!cleanShopName) {
    errors.push('Shop name is required');
  } else if (cleanShopName.length < SHOP_NAME_MIN_LENGTH) {
    errors.push(
      `Shop name must be at least ${SHOP_NAME_MIN_LENGTH} characters long`
    );
  } else if (cleanShopName.length > SHOP_NAME_MAX_LENGTH) {
    errors.push(
      `Shop name cannot exceed ${SHOP_NAME_MAX_LENGTH} characters`
    );
  }

  const cleanShopPhone = typeof shopPhone === 'string' ? shopPhone.trim() : '';
  if (!cleanShopPhone) {
    errors.push('Shop phone number is required');
  } else if (!INDIAN_MOBILE_REGEX.test(cleanShopPhone)) {
    errors.push(
      'Shop phone number must be a valid 10-digit Indian mobile number starting with 6-9'
    );
  }

  const cleanAddress = typeof address === 'string' ? address.trim() : '';
  if (!cleanAddress) {
    errors.push('Shop address is required');
  } else if (cleanAddress.length < SHOP_ADDRESS_MIN_LENGTH) {
    errors.push(
      `Shop address must be at least ${SHOP_ADDRESS_MIN_LENGTH} characters long`
    );
  } else if (cleanAddress.length > SHOP_ADDRESS_MAX_LENGTH) {
    errors.push(
      `Shop address cannot exceed ${SHOP_ADDRESS_MAX_LENGTH} characters`
    );
  }

  return {
    errors,
    values: {
      shopName: cleanShopName,
      phone: cleanShopPhone,
      address: cleanAddress,
    },
  };
};
