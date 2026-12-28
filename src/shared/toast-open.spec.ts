import { expect, test, vi } from 'vitest';
import { ToastService } from '@melodicdev/components/toast';
import { opens } from './toast-open';

function shown(go: () => void): HTMLElement {
	const toast = new ToastService().show({ title: 'Queue wraps needs you', duration: 0 });
	opens(toast, go);
	return toast.element;
}

test('a click goes there and the notification is gone', () => {
	const go = vi.fn();
	const el = shown(go);
	el.shadowRoot!.querySelector<HTMLElement>('.ml-toast__title')!.click();
	expect(go).toHaveBeenCalledTimes(1);
	expect(el.isConnected).toBe(false);
});

test('Enter does the same', () => {
	const go = vi.fn();
	shown(go).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
	expect(go).toHaveBeenCalledTimes(1);
});

test('its Dismiss button only dismisses', () => {
	const go = vi.fn();
	const el = shown(go);
	el.shadowRoot!.querySelector<HTMLElement>('.ml-toast__dismiss')!.click();
	expect(go).not.toHaveBeenCalled();
	expect(el.isConnected).toBe(false);
});
