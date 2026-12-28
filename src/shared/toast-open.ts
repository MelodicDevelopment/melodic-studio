/** What a toast hands back (`ToastService.show`), as much of it as is needed here. */
interface Shown {
	dismiss(): void;
	readonly element: HTMLElement;
}

/**
 * A notification about something goes there when clicked, or on Enter while it has the focus, and is gone.
 * Its own Dismiss button still only dismisses. The look is in global.css (`ml-toast[data-opens]`).
 */
export function opens(toast: Shown, go: () => unknown): void {
	const el = toast.element;
	el.dataset.opens = '';
	el.tabIndex = 0;
	const follow = (e: Event): void => {
		if (e.composedPath().some((n) => n instanceof HTMLButtonElement)) {
			return;
		}
		toast.dismiss();
		void go();
	};
	el.addEventListener('click', follow);
	el.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') {
			follow(e);
		}
	});
}
