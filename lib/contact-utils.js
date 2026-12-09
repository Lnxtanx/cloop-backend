/**
 * Shared contact normalization and validation helpers for signup, login, and profile routes.
 */

function stripHiddenChars(value) {
	return String(value || '')
		.trim()
		.replace(/[\u200B-\u200D\uFEFF\u00A0]/g, '')
		.replace(/\s+/g, ' ');
}

function normalizeEmail(rawEmail) {
	return stripHiddenChars(rawEmail).replace(/\s+/g, '').toLowerCase();
}

function isValidEmail(email) {
	const clean = normalizeEmail(email);
	if (!clean || clean.length > 100) return false;
	return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean);
}

function isSyntheticGuestEmail(email) {
	return /^(GUEST|DEMO)-/i.test(stripHiddenChars(email));
}

function parsePhoneInput(rawPhone) {
	const stripped = stripHiddenChars(rawPhone).replace(/[\s\-().]+/g, '').replace(/^00/, '+');
	if (!stripped || !/^\+?\d{10,15}$/.test(stripped)) {
		return { valid: false, normalized: null, candidates: [] };
	}

	const digitsOnly = stripped.replace(/\D/g, '');
	const candidateSet = new Set([stripped, digitsOnly, `+${digitsOnly}`]);

	if (digitsOnly.length === 10) {
		candidateSet.add(`+91${digitsOnly}`);
		candidateSet.add(`91${digitsOnly}`);
		candidateSet.add(`0${digitsOnly}`);
	} else if (digitsOnly.length === 12 && digitsOnly.startsWith('91')) {
		const local10 = digitsOnly.slice(2);
		candidateSet.add(local10);
		candidateSet.add(`0${local10}`);
	} else if (digitsOnly.length === 11 && digitsOnly.startsWith('0')) {
		const local10 = digitsOnly.slice(1);
		candidateSet.add(local10);
		candidateSet.add(`+91${local10}`);
		candidateSet.add(`91${local10}`);
	}

	return {
		valid: true,
		normalized: stripped.slice(0, 50),
		candidates: Array.from(candidateSet),
	};
}

module.exports = {
	stripHiddenChars,
	normalizeEmail,
	isValidEmail,
	isSyntheticGuestEmail,
	parsePhoneInput,
};
